import express, { type Application, type Request, type Response } from "express";
import { z } from "zod";
import { requireAdmin } from "./auth.js";
import { pool } from "./db.js";
import { FreightInputError } from "./checkout-offset-emissions.js";
import {
  cancelCheckoutOffset,
  commitCheckoutOffset,
  findMerchantByPublicKey,
  findMerchantBySecretKey,
  generateMerchantKeys,
  markSettled,
  merchantSummary,
  originAllowed,
  publicCertificate,
  quoteCheckoutOffset,
  renderCertificateHtml,
  retryPendingAllocations,
  settlementReport,
  type CheckoutMerchant,
} from "./checkout-offset-service.js";

const fail = (res: Response, error: unknown) => {
  const status = error instanceof FreightInputError
    ? 400
    : typeof error === "object" && error && "status" in error ? Number((error as { status: number }).status) : 500;
  if (status >= 500) console.error("[checkout-offset]", error);
  return res.status(status).json({ error: status >= 500 ? "Erro interno" : error instanceof Error ? error.message : "Erro" });
};

const coordinates = z.object({ lat: z.coerce.number().min(-90).max(90), lon: z.coerce.number().min(-180).max(180) });

const quoteSchema = z.object({
  publicKey: z.string().min(10).max(120),
  weightKg: z.coerce.number().positive().max(30000),
  distanceKm: z.coerce.number().nonnegative().max(20000).optional(),
  originCep: z.string().max(12).optional(),
  destinationCep: z.string().max(12).optional(),
  origin: coordinates.optional(),
  destination: coordinates.optional(),
  mode: z.enum(["road", "air", "van"]).optional(),
  lastMileKm: z.coerce.number().nonnegative().max(500).optional(),
  extraKgCO2e: z.coerce.number().nonnegative().max(100000).optional(),
  multiplier: z.coerce.number().int().min(1).max(3).optional(),
});

// Limite simples por IP para a rota pública de cotação (protege o cálculo e o Valhalla).
const hits = new Map<string, { count: number; resetAt: number }>();
function rateLimited(req: Request, limit = 120): boolean {
  // A API roda atrás do proxy do Render sem `trust proxy`: req.ip seria o mesmo para todos.
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const key = forwarded || req.ip || "unknown";
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || entry.resetAt < now) {
    hits.set(key, { count: 1, resetAt: now + 60_000 });
    if (hits.size > 10_000) hits.clear();
    return false;
  }
  entry.count += 1;
  return entry.count > limit;
}

/**
 * O widget roda no domínio do lojista. Para evitar preflight (o CORS global da API
 * só libera o nosso front), ele envia `text/plain` com JSON no corpo; aqui
 * liberamos a origem apenas se ela estiver na allowlist do lojista.
 */
const parseWidgetBody = (req: Request): unknown => {
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { return null; }
  }
  return req.body;
};

const secretFrom = (req: Request) => {
  const header = req.headers.authorization;
  return header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
};

type MerchantRequest = Request & { merchant?: CheckoutMerchant };

async function requireMerchantSecret(req: MerchantRequest, res: Response, next: () => void) {
  try {
    const merchant = await findMerchantBySecretKey(secretFrom(req));
    if (!merchant) return res.status(401).json({ error: "Chave secreta inválida" });
    req.merchant = merchant;
    return next();
  } catch (error) { return fail(res, error); }
}

export function registerCheckoutOffsetRoutes(app: Application) {
  const textBody = express.text({ type: "text/plain", limit: "16kb" });

  app.post("/api/checkout-offset/v1/quote", textBody, async (req: Request, res: Response) => {
    if (rateLimited(req)) return res.status(429).json({ error: "Muitas cotações; tente em instantes" });
    const parsed = quoteSchema.safeParse(parseWidgetBody(req));
    if (!parsed.success) return res.status(400).json({ error: "Cotação inválida", details: parsed.error.flatten() });
    try {
      const merchant = await findMerchantByPublicKey(parsed.data.publicKey);
      if (!merchant) return res.status(404).json({ error: "Lojista não encontrado" });
      const origin = req.headers.origin;
      if (origin) {
        if (!originAllowed(merchant, origin)) return res.status(403).json({ error: "Domínio não autorizado para este lojista" });
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }
      // Sem Origin = chamada servidor-a-servidor (plugin); a cotação é assinada e só
      // vira pedido com a chave secreta do lojista no /commit.
      const { publicKey: _publicKey, ...input } = parsed.data;
      res.setHeader("Cache-Control", "no-store");
      return res.json(await quoteCheckoutOffset(merchant, input));
    } catch (error) { return fail(res, error); }
  });

  app.post("/api/checkout-offset/v1/commit", requireMerchantSecret, async (req: MerchantRequest, res: Response) => {
    const parsed = z.object({
      quoteToken: z.string().min(20).max(4000),
      externalOrderId: z.string().min(1).max(120),
      customerEmail: z.string().email().max(320).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Dados inválidos", details: parsed.error.flatten() });
    try {
      const { offset, idempotent } = await commitCheckoutOffset(req.merchant as CheckoutMerchant, parsed.data);
      const base = (process.env.PUBLIC_API_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
      return res.status(idempotent ? 200 : 201).json({
        id: offset.id,
        status: offset.status,
        mode: offset.mode,
        ecotUnits: Number(offset.ecot_units),
        kgCO2e: Number(offset.kg_co2e),
        priceBrl: Number(offset.price_brl),
        certificateUrl: `${base}/api/checkout-offset/v1/certificates/${offset.certificate_code}`,
        idempotent,
      });
    } catch (error) { return fail(res, error); }
  });

  app.post("/api/checkout-offset/v1/cancel", requireMerchantSecret, async (req: MerchantRequest, res: Response) => {
    const parsed = z.object({ externalOrderId: z.string().min(1).max(120) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "externalOrderId obrigatório" });
    try {
      const offset = await cancelCheckoutOffset(req.merchant as CheckoutMerchant, parsed.data.externalOrderId);
      return res.json({ id: offset.id, status: offset.status });
    } catch (error) { return fail(res, error); }
  });

  app.get("/api/checkout-offset/v1/summary", requireMerchantSecret, async (req: MerchantRequest, res: Response) => {
    try {
      return res.json(await merchantSummary(req.merchant as CheckoutMerchant, String(req.query.month || "")));
    } catch (error) { return fail(res, error); }
  });

  app.get("/api/checkout-offset/v1/certificates/:code", async (req: Request, res: Response) => {
    try {
      const raw = req.params.code;
      const cert = await publicCertificate(Array.isArray(raw) ? raw[0] : String(raw));
      if (!cert) return res.status(404).send("Certificado não encontrado");
      if (String(req.query.format) === "json" || req.accepts(["html", "json"]) === "json") return res.json(cert);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.send(renderCertificateHtml(cert));
    } catch (error) { return fail(res, error); }
  });

  // ---------- Admin ----------
  app.get("/api/admin/checkout-offset/merchants", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const { rows } = await pool.query(
        `SELECT id,name,legal_document,billing_email,public_key,secret_key_hint,allowed_origins,mode,status,
                price_per_kg_brl,platform,created_at FROM checkout_merchants ORDER BY created_at DESC`,
      );
      return res.json(rows);
    } catch (error) { return fail(res, error); }
  });

  app.post("/api/admin/checkout-offset/merchants", requireAdmin, async (req: Request, res: Response) => {
    const parsed = z.object({
      name: z.string().min(2).max(255),
      legalDocument: z.string().max(30).optional(),
      billingEmail: z.string().email(),
      allowedOrigins: z.array(z.string().max(255)).max(20).default([]),
      pricePerKgBrl: z.coerce.number().positive().optional(),
      platform: z.enum(["woocommerce", "nuvemshop", "medusa", "shopify", "custom"]).optional(),
      notes: z.string().max(2000).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Dados inválidos", details: parsed.error.flatten() });
    try {
      const keys = generateMerchantKeys();
      const { rows } = await pool.query(
        `INSERT INTO checkout_merchants(name,legal_document,billing_email,public_key,secret_key_hash,secret_key_hint,
           allowed_origins,price_per_kg_brl,platform,notes)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,name,public_key,mode,status`,
        [parsed.data.name, parsed.data.legalDocument ?? null, parsed.data.billingEmail, keys.publicKey, keys.secretKeyHash,
          keys.secretKeyHint, parsed.data.allowedOrigins, parsed.data.pricePerKgBrl ?? null, parsed.data.platform ?? null,
          parsed.data.notes ?? null],
      );
      // A chave secreta só é exibida nesta resposta.
      return res.status(201).json({ ...rows[0], secretKey: keys.secretKey });
    } catch (error) { return fail(res, error); }
  });

  app.patch("/api/admin/checkout-offset/merchants/:id", requireAdmin, async (req: Request, res: Response) => {
    const parsed = z.object({
      mode: z.enum(["sandbox", "live"]).optional(),
      status: z.enum(["active", "paused", "closed"]).optional(),
      allowedOrigins: z.array(z.string().max(255)).max(20).optional(),
      pricePerKgBrl: z.coerce.number().positive().nullable().optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Dados inválidos" });
    try {
      const current = await pool.query("SELECT * FROM checkout_merchants WHERE id=$1", [req.params.id]);
      if (!current.rows[0]) return res.status(404).json({ error: "Lojista não encontrado" });
      const origins = parsed.data.allowedOrigins ?? current.rows[0].allowed_origins;
      if (parsed.data.mode === "live" && !origins.length) {
        return res.status(409).json({ error: "Cadastre ao menos um domínio autorizado antes de ir para produção" });
      }
      const { rows } = await pool.query(
        `UPDATE checkout_merchants SET mode=COALESCE($2,mode),status=COALESCE($3,status),allowed_origins=$4,
           price_per_kg_brl=CASE WHEN $5::boolean THEN $6 ELSE price_per_kg_brl END,updated_at=NOW()
         WHERE id=$1 RETURNING id,name,mode,status,allowed_origins,price_per_kg_brl`,
        [req.params.id, parsed.data.mode ?? null, parsed.data.status ?? null, origins,
          parsed.data.pricePerKgBrl !== undefined, parsed.data.pricePerKgBrl ?? null],
      );
      return res.json(rows[0]);
    } catch (error) { return fail(res, error); }
  });

  app.post("/api/admin/checkout-offset/merchants/:id/rotate-secret", requireAdmin, async (req: Request, res: Response) => {
    try {
      const keys = generateMerchantKeys();
      const { rows } = await pool.query(
        "UPDATE checkout_merchants SET secret_key_hash=$2,secret_key_hint=$3,updated_at=NOW() WHERE id=$1 RETURNING id",
        [req.params.id, keys.secretKeyHash, keys.secretKeyHint],
      );
      if (!rows[0]) return res.status(404).json({ error: "Lojista não encontrado" });
      return res.json({ id: rows[0].id, secretKey: keys.secretKey });
    } catch (error) { return fail(res, error); }
  });

  app.get("/api/admin/checkout-offset/settlement", requireAdmin, async (req: Request, res: Response) => {
    const month = String(req.query.month || "");
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: "Informe month=AAAA-MM" });
    try { return res.json({ month, merchants: await settlementReport(month) }); }
    catch (error) { return fail(res, error); }
  });

  app.post("/api/admin/checkout-offset/settlement/:merchantId", requireAdmin, async (req: Request, res: Response) => {
    const parsed = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/), reference: z.string().min(2).max(120) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Informe month e reference (ex.: número da NF)" });
    try {
      const settled = await markSettled(Number(req.params.merchantId), parsed.data.month, parsed.data.reference);
      return res.json({ settled });
    } catch (error) { return fail(res, error); }
  });

  app.post("/api/admin/checkout-offset/retry-allocations", requireAdmin, async (_req: Request, res: Response) => {
    try { return res.json({ allocated: await retryPendingAllocations(200) }); }
    catch (error) { return fail(res, error); }
  });
}

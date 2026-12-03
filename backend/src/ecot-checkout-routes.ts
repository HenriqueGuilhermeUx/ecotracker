import type { Application, NextFunction, Request, Response } from "express";
import { z } from "zod";
import { requireAdmin } from "./auth.js";
import { pool } from "./db.js";
import {
  adminOverview,
  authenticatePartnerKey,
  createCompensation,
  estimationConfig,
  extractApiKey,
  generateApiKey,
  getPartnerCompensation,
  parseMonth,
  partnerStatement,
  priceFor,
  publicReceipt,
  receiptHtml,
  resolveGrams,
  statementCsv,
  voidCompensation,
  type CompensationInput,
  type EcotPartnerContext,
} from "./ecot-checkout.js";
import { createRateLimiter } from "./security.js";

type PartnerRequest = Request & { ecotPartner?: EcotPartnerContext };

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || "";

const fail = (res: Response, error: unknown) => {
  const status = typeof error === "object" && error && "status" in error ? Number((error as { status: number }).status) : 500;
  const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : undefined;
  if (status >= 500) console.error("[ecot-checkout]", error);
  return res.status(status).json({
    error: status >= 500 ? "Erro interno" : error instanceof Error ? error.message : "Erro",
    ...(code && status < 500 ? { code } : {}),
  });
};

// Por chave de API: 1.200 requisições por minuto.
const partnerLimiter = createRateLimiter({ name: "ecot-partner", windowMs: 60_000, max: 1200 });
// Comprovante público: 120 aberturas por minuto por IP.
const receiptLimiter = createRateLimiter({ name: "ecot-receipt", windowMs: 60_000, max: 120 }).middleware();

async function requirePartner(req: PartnerRequest, res: Response, next: NextFunction) {
  try {
    const rawKey = extractApiKey(req.headers);
    if (!rawKey) return res.status(401).json({ error: "Chave de API ausente", code: "MISSING_API_KEY" });
    const partner = await authenticatePartnerKey(rawKey);
    if (!partner) return res.status(401).json({ error: "Chave de API inválida, revogada ou parceiro suspenso", code: "INVALID_API_KEY" });
    const limit = partnerLimiter.hit(String(partner.keyId));
    if (!limit.allowed) {
      res.setHeader("Retry-After", String(limit.retryAfterSeconds));
      return res.status(429).json({ error: "Limite de requisições atingido", code: "RATE_LIMITED" });
    }
    req.ecotPartner = partner;
    res.setHeader("X-ECOT-Environment", partner.environment);
    return next();
  } catch (error) {
    return fail(res, error);
  }
}

const orderIdSchema = z.string().trim().min(1).max(120).regex(/^[\w.:#/-]+$/, "Use letras, números e . _ - : # /");
// Ou kg declarados pelo parceiro, ou peso + distância para o EcoTracker estimar. Nunca os dois.
const amountSchema = z.object({
  kg: z.coerce.number().positive().max(10_000).optional(),
  weightKg: z.coerce.number().positive().max(50_000).optional(),
  distanceKm: z.coerce.number().positive().max(10_000).optional(),
}).superRefine((value, ctx) => {
  const declared = value.kg != null;
  const estimated = value.weightKg != null || value.distanceKm != null;
  const estimateComplete = value.weightKg != null && value.distanceKm != null;
  if (declared === estimated || (estimated && !estimateComplete)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Informe kg OU weightKg + distanceKm" });
  }
}).transform((value): CompensationInput => (value.kg != null
  ? { kg: value.kg }
  : { weightKg: value.weightKg as number, distanceKm: value.distanceKm as number }));

export function registerEcotCheckoutRoutes(app: Application) {
  // -------------------------------------------------------------------------
  // API do parceiro (servidor a servidor; a chave nunca deve ir para o navegador)
  // -------------------------------------------------------------------------

  app.post("/api/ecot/v1/compensations", requirePartner, async (req: PartnerRequest, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const order = orderIdSchema.safeParse(body.orderId);
    const amount = amountSchema.safeParse({ kg: body.kg, weightKg: body.weightKg, distanceKm: body.distanceKm });
    if (!order.success || !amount.success) {
      return res.status(400).json({
        error: "Envie orderId e, ou kg, ou weightKg com distanceKm",
        code: "INVALID_REQUEST",
        details: { orderId: order.success ? undefined : order.error.flatten().formErrors, amount: amount.success ? undefined : "Informe kg OU weightKg + distanceKm" },
      });
    }
    try {
      const result = await createCompensation(req.ecotPartner!, order.data, amount.data);
      return res.status(result.created ? 201 : 200).json({ ...result.compensation, idempotent: !result.created });
    } catch (error) { return fail(res, error); }
  });

  app.get("/api/ecot/v1/compensations/:code", requirePartner, async (req: PartnerRequest, res: Response) => {
    try {
      const compensation = await getPartnerCompensation(req.ecotPartner!, one(req.params.code));
      if (!compensation) return res.status(404).json({ error: "Compensação não encontrada", code: "NOT_FOUND" });
      return res.json(compensation);
    } catch (error) { return fail(res, error); }
  });

  app.post("/api/ecot/v1/compensations/:code/void", requirePartner, async (req: PartnerRequest, res: Response) => {
    const parsed = z.object({ reason: z.string().trim().max(255).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Motivo inválido", code: "INVALID_REQUEST" });
    try {
      return res.json(await voidCompensation(req.ecotPartner!, one(req.params.code), parsed.data.reason));
    } catch (error) { return fail(res, error); }
  });

  // Prévia sem alocar: quantos kg e quanto custaria.
  app.get("/api/ecot/v1/estimate", requirePartner, (req: PartnerRequest, res: Response) => {
    const amount = amountSchema.safeParse({ kg: req.query.kg, weightKg: req.query.weightKg, distanceKm: req.query.distanceKm });
    if (!amount.success) return res.status(400).json({ error: "Informe kg OU weightKg + distanceKm", code: "INVALID_REQUEST" });
    const resolved = resolveGrams(amount.data);
    const partner = req.ecotPartner!;
    return res.json({
      kg: resolved.grams / 1000,
      method: resolved.method,
      methodologyVersion: resolved.methodologyVersion,
      pricePerKgBrl: partner.pricePerKgBrl,
      amountBrl: priceFor(resolved.grams, partner.pricePerKgBrl),
    });
  });

  app.get("/api/ecot/v1/statement", requirePartner, async (req: PartnerRequest, res: Response) => {
    try {
      const partner = req.ecotPartner!;
      const statement = await partnerStatement(partner.partnerId, partner.environment, parseMonth(one(req.query.month as string | string[] | undefined)));
      if (req.query.format === "csv") {
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="ecot-${statement.month}-${partner.environment}.csv"`);
        return res.send(statementCsv(statement));
      }
      return res.json(statement);
    } catch (error) { return fail(res, error); }
  });

  // -------------------------------------------------------------------------
  // Comprovante público (sem dados pessoais do comprador)
  // -------------------------------------------------------------------------

  app.get("/api/ecot/receipts/:code", receiptLimiter, async (req: Request, res: Response) => {
    try {
      const receipt = await publicReceipt(one(req.params.code));
      if (!receipt) return res.status(404).json({ error: "Comprovante não encontrado" });
      res.setHeader("Cache-Control", "public, max-age=300");
      return res.json(receipt);
    } catch (error) { return fail(res, error); }
  });

  app.get("/api/ecot/r/:code", receiptLimiter, async (req: Request, res: Response) => {
    try {
      const receipt = await publicReceipt(one(req.params.code));
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("X-Robots-Tag", "noindex");
      if (!receipt) return res.status(404).send("<!doctype html><meta charset=\"utf-8\"><title>Comprovante não encontrado</title><p>Comprovante ECOT não encontrado.</p>");
      res.setHeader("Cache-Control", "public, max-age=300");
      return res.send(receiptHtml(receipt));
    } catch (error) { return fail(res, error); }
  });

  // -------------------------------------------------------------------------
  // Administração
  // -------------------------------------------------------------------------

  app.get("/api/admin/ecot-checkout/overview", requireAdmin, async (_req: Request, res: Response) => {
    try { return res.json({ ...(await adminOverview()), methodology: estimationConfig() }); }
    catch (error) { return fail(res, error); }
  });

  app.post("/api/admin/ecot-checkout/partners", requireAdmin, async (req: Request, res: Response) => {
    const parsed = z.object({
      name: z.string().trim().min(2).max(255),
      displayName: z.string().trim().min(2).max(120),
      contactEmail: z.string().trim().email(),
      legalName: z.string().trim().max(255).optional(),
      taxId: z.string().trim().max(32).optional(),
      pricePerKgBrl: z.coerce.number().positive().max(100).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Parceiro inválido", details: parsed.error.flatten() });
    try {
      const d = parsed.data;
      const { rows } = await pool.query(
        `INSERT INTO ecot_checkout_partners(name,display_name,contact_email,legal_name,tax_id,price_per_kg_brl)
         VALUES($1,$2,$3,$4,$5,COALESCE($6,0.25)) RETURNING public_id,name,display_name,contact_email,price_per_kg_brl,status`,
        [d.name, d.displayName, d.contactEmail, d.legalName ?? null, d.taxId ?? null, d.pricePerKgBrl ?? null],
      );
      return res.status(201).json(rows[0]);
    } catch (error) { return fail(res, error); }
  });

  app.patch("/api/admin/ecot-checkout/partners/:publicId", requireAdmin, async (req: Request, res: Response) => {
    const parsed = z.object({
      status: z.enum(["active", "suspended"]).optional(),
      displayName: z.string().trim().min(2).max(120).optional(),
      pricePerKgBrl: z.coerce.number().positive().max(100).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Alteração inválida", details: parsed.error.flatten() });
    try {
      const { rows } = await pool.query(
        `UPDATE ecot_checkout_partners SET status=COALESCE($2,status),display_name=COALESCE($3,display_name),
           price_per_kg_brl=COALESCE($4,price_per_kg_brl),updated_at=NOW()
         WHERE public_id::text=$1 RETURNING public_id,name,display_name,price_per_kg_brl,status`,
        [one(req.params.publicId), parsed.data.status ?? null, parsed.data.displayName ?? null, parsed.data.pricePerKgBrl ?? null],
      );
      if (!rows[0]) return res.status(404).json({ error: "Parceiro não encontrado" });
      return res.json(rows[0]);
    } catch (error) { return fail(res, error); }
  });

  app.post("/api/admin/ecot-checkout/partners/:publicId/keys", requireAdmin, async (req: Request, res: Response) => {
    const parsed = z.object({ environment: z.enum(["live", "test"]), label: z.string().trim().max(120).optional() }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Informe environment: live ou test" });
    try {
      const partner = await pool.query("SELECT id FROM ecot_checkout_partners WHERE public_id::text=$1", [one(req.params.publicId)]);
      if (!partner.rows[0]) return res.status(404).json({ error: "Parceiro não encontrado" });
      const key = generateApiKey(parsed.data.environment);
      const { rows } = await pool.query(
        `INSERT INTO ecot_checkout_api_keys(partner_id,environment,key_prefix,key_hash,label)
         VALUES($1,$2,$3,$4,$5) RETURNING id,environment,key_prefix,label,created_at`,
        [partner.rows[0].id, parsed.data.environment, key.prefix, key.hash, parsed.data.label ?? null],
      );
      res.setHeader("Cache-Control", "no-store");
      return res.status(201).json({ ...rows[0], apiKey: key.rawKey, warning: "Guarde esta chave agora: ela não será exibida de novo." });
    } catch (error) { return fail(res, error); }
  });

  app.post("/api/admin/ecot-checkout/keys/:id/revoke", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { rows } = await pool.query(
        "UPDATE ecot_checkout_api_keys SET revoked_at=COALESCE(revoked_at,NOW()) WHERE id=$1 RETURNING id,key_prefix,revoked_at",
        [Number(one(req.params.id)) || 0],
      );
      if (!rows[0]) return res.status(404).json({ error: "Chave não encontrada" });
      return res.json(rows[0]);
    } catch (error) { return fail(res, error); }
  });

  // Registra um lote JÁ APOSENTADO no registro de origem. Nada aqui compra ou aposenta créditos.
  app.post("/api/admin/ecot-checkout/pools", requireAdmin, async (req: Request, res: Response) => {
    const parsed = z.object({
      environment: z.enum(["live", "test"]),
      registry: z.string().trim().min(2).max(100),
      projectName: z.string().trim().min(2).max(255),
      registryProjectId: z.string().trim().min(1).max(150),
      projectUrl: z.string().trim().url().startsWith("https://").optional(),
      vintage: z.string().trim().max(20).optional(),
      creditType: z.enum(["removal", "avoidance", "mixed"]),
      retirementReference: z.string().trim().min(1).max(255),
      retirementUrl: z.string().trim().url().startsWith("https://").optional(),
      retirementSerials: z.string().trim().min(1).max(4000),
      retiredAt: z.coerce.date(),
      beneficiary: z.string().trim().max(255).optional(),
      totalKg: z.coerce.number().positive().max(10_000_000),
      costBrl: z.coerce.number().nonnegative().optional(),
      notes: z.string().trim().max(2000).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Lote inválido", details: parsed.error.flatten() });
    const d = parsed.data;
    if (d.environment === "live" && !d.retirementUrl) {
      return res.status(400).json({ error: "Lote live exige o link público da aposentadoria (retirementUrl)" });
    }
    if (d.retiredAt.getTime() > Date.now()) return res.status(400).json({ error: "A data de aposentadoria não pode estar no futuro" });
    try {
      const { rows } = await pool.query(
        `INSERT INTO ecot_checkout_pools(environment,registry,project_name,registry_project_id,project_url,vintage,credit_type,
           retirement_reference,retirement_url,retirement_serials,retired_at,beneficiary,total_g,cost_brl,notes)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING public_code,environment,project_name,retirement_reference,total_g,status`,
        [d.environment, d.registry, d.projectName, d.registryProjectId, d.projectUrl ?? null, d.vintage ?? null, d.creditType,
          d.retirementReference, d.retirementUrl ?? null, d.retirementSerials, d.retiredAt, d.beneficiary ?? null,
          Math.round(d.totalKg * 1000), d.costBrl ?? null, d.notes ?? null],
      );
      return res.status(201).json({ ...rows[0], totalKg: Number(rows[0].total_g) / 1000 });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return res.status(409).json({ error: "Esta aposentadoria já foi registrada" });
      return fail(res, error);
    }
  });

  app.post("/api/admin/ecot-checkout/pools/:publicCode/close", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { rows } = await pool.query(
        "UPDATE ecot_checkout_pools SET status='closed' WHERE public_code::text=$1 RETURNING public_code,status",
        [one(req.params.publicCode)],
      );
      if (!rows[0]) return res.status(404).json({ error: "Lote não encontrado" });
      return res.json(rows[0]);
    } catch (error) { return fail(res, error); }
  });

  app.get("/api/admin/ecot-checkout/partners/:publicId/statement", requireAdmin, async (req: Request, res: Response) => {
    try {
      const partner = await pool.query("SELECT id FROM ecot_checkout_partners WHERE public_id::text=$1", [one(req.params.publicId)]);
      if (!partner.rows[0]) return res.status(404).json({ error: "Parceiro não encontrado" });
      const environment = req.query.environment === "test" ? "test" : "live";
      const statement = await partnerStatement(Number(partner.rows[0].id), environment, parseMonth(one(req.query.month as string | string[] | undefined)));
      if (req.query.format === "csv") {
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        return res.send(statementCsv(statement));
      }
      return res.json(statement);
    } catch (error) { return fail(res, error); }
  });
}

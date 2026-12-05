import crypto from "node:crypto";
import type pg from "pg";
import { pool, withTransaction } from "./db.js";
import { estimateFreightEmissions, priceOffset, type FreightEstimate, type FreightInput } from "./checkout-offset-emissions.js";

export type CheckoutMerchant = {
  id: string;
  name: string;
  billing_email: string;
  public_key: string;
  allowed_origins: string[];
  mode: "sandbox" | "live";
  status: "active" | "paused" | "closed";
  price_per_kg_brl: string | null;
};

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

const signingSecret = () => {
  const secret = process.env.CHECKOUT_OFFSET_SIGNING_SECRET || process.env.JWT_SECRET;
  if (!secret && process.env.NODE_ENV === "production") throw httpError(503, "Checkout Verde sem segredo de assinatura configurado");
  return secret || "development-checkout-offset-secret";
};

export const hashSecretKey = (secretKey: string) => crypto.createHash("sha256").update(secretKey).digest("hex");

export function generateMerchantKeys() {
  const publicKey = `eco_pk_${crypto.randomBytes(18).toString("base64url")}`;
  const secretKey = `eco_sk_${crypto.randomBytes(32).toString("base64url")}`;
  return { publicKey, secretKey, secretKeyHash: hashSecretKey(secretKey), secretKeyHint: secretKey.slice(-6) };
}

/** Claim exibido ao cliente. Só usa "compensação" quando a operação habilitar explicitamente. */
export function publicClaim() {
  const offset = process.env.CHECKOUT_OFFSET_CLAIM === "offset";
  return offset
    ? { kind: "offset" as const, label: "Compensar a emissão desta entrega" }
    : { kind: "contribution" as const, label: "Contribuir com um projeto climático pela emissão desta entrega" };
}

export async function findMerchantByPublicKey(publicKey: string): Promise<CheckoutMerchant | null> {
  if (!/^eco_pk_[A-Za-z0-9_-]{10,80}$/.test(publicKey)) return null;
  const { rows } = await pool.query("SELECT * FROM checkout_merchants WHERE public_key=$1 AND status='active'", [publicKey]);
  return rows[0] || null;
}

export async function findMerchantBySecretKey(secretKey: string): Promise<CheckoutMerchant | null> {
  if (!/^eco_sk_[A-Za-z0-9_-]{20,}$/.test(secretKey)) return null;
  const { rows } = await pool.query("SELECT * FROM checkout_merchants WHERE secret_key_hash=$1 AND status='active'", [hashSecretKey(secretKey)]);
  return rows[0] || null;
}

export function originAllowed(merchant: CheckoutMerchant, origin: string | undefined): boolean {
  const allowed = merchant.allowed_origins || [];
  if (!allowed.length) return merchant.mode === "sandbox";
  if (!origin) return false;
  let hostname = "";
  try { hostname = new URL(origin).hostname; } catch { return false; }
  return allowed.some((entry) => entry === origin || (entry.startsWith("*.") && hostname.endsWith(entry.slice(1))));
}

async function pricePerKgFor(merchant: CheckoutMerchant): Promise<number> {
  if (merchant.price_per_kg_brl != null) return Number(merchant.price_per_kg_brl);
  const configured = Number(process.env.CHECKOUT_OFFSET_PRICE_PER_KG_BRL);
  if (Number.isFinite(configured) && configured > 0) return configured;
  const { rows } = await pool.query(`
    SELECT MIN(b.price_per_token) AS price FROM ecot_batches b
    JOIN carbon_projects p ON p.id=b.project_id
    WHERE b.status='active' AND b.available_tokens>0 AND p.verification_status='verified'`);
  const fromBatches = Number(rows[0]?.price);
  return Number.isFinite(fromBatches) && fromBatches > 0 ? fromBatches : 0.15;
}

type QuotePayload = { v: 1; m: string; kg: number; u: number; x: number; p: number; ppk: number; exp: number; e: Partial<FreightEstimate> };

const b64 = (value: string) => Buffer.from(value).toString("base64url");

export function signQuote(payload: QuotePayload): string {
  const body = b64(JSON.stringify(payload));
  const signature = crypto.createHmac("sha256", signingSecret()).update(body).digest("base64url");
  return `${body}.${signature}`;
}

/**
 * `graceMs` permite confirmar pedidos pagos depois da validade da cotação (Pix agendado,
 * boleto): o preço já foi cobrado do cliente pelo lojista, então honramos a cotação.
 */
export function verifyQuote(token: string, now = Date.now(), graceMs = 0): QuotePayload {
  const [body, signature] = String(token || "").split(".");
  if (!body || !signature) throw httpError(400, "quoteToken inválido");
  const expected = crypto.createHmac("sha256", signingSecret()).update(body).digest("base64url");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw httpError(400, "quoteToken inválido");
  const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as QuotePayload;
  if (payload.v !== 1 || payload.exp + graceMs < now) throw httpError(410, "quoteToken expirado; gere uma nova cotação");
  return payload;
}

export async function quoteCheckoutOffset(merchant: CheckoutMerchant, input: FreightInput & { multiplier?: number }) {
  const estimate = await estimateFreightEmissions(input);
  const pricePerKg = await pricePerKgFor(merchant);
  const price = priceOffset(estimate.kgCO2e, pricePerKg, input.multiplier);
  const ttlMinutes = Math.max(5, Math.min(1440, Number(process.env.CHECKOUT_OFFSET_QUOTE_TTL_MINUTES) || 120));
  const expiresAt = Date.now() + ttlMinutes * 60_000;
  const { factors: _factors, methodology: _methodology, ...compactEstimate } = estimate;
  const quoteToken = signQuote({
    v: 1, m: String(merchant.id), kg: estimate.kgCO2e, u: price.ecotUnits, x: price.multiplier,
    p: price.priceBrl, ppk: pricePerKg, exp: expiresAt, e: compactEstimate,
  });
  return {
    mode: merchant.mode,
    claim: publicClaim(),
    kgCO2e: estimate.kgCO2e,
    ecotUnits: price.ecotUnits,
    multiplier: price.multiplier,
    priceBrl: price.priceBrl,
    currency: "BRL",
    estimate,
    quoteToken,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

const settlementMonth = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit" }).formatToParts(date);
  return `${parts.find((p) => p.type === "year")?.value}-${parts.find((p) => p.type === "month")?.value}`;
};

/** Aloca ECOT de lotes ativos (FIFO) dentro da transação, com trava de linha. */
async function allocateUnits(client: pg.PoolClient, offsetId: string, units: number): Promise<boolean> {
  const { rows: batches } = await client.query(`
    SELECT b.id, b.available_tokens FROM ecot_batches b
    JOIN carbon_projects p ON p.id=b.project_id
    WHERE b.status='active' AND b.available_tokens>0 AND p.verification_status='verified'
    ORDER BY b.created_at ASC, b.id ASC
    FOR UPDATE OF b`);
  const total = batches.reduce((sum: number, row: { available_tokens: string }) => sum + Number(row.available_tokens), 0);
  if (total < units) return false;
  let remaining = units;
  for (const batch of batches as Array<{ id: string; available_tokens: string }>) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, Number(batch.available_tokens));
    await client.query(
      `UPDATE ecot_batches SET available_tokens=available_tokens-$2,
         status=CASE WHEN available_tokens-$2=0 THEN 'sold_out' ELSE status END WHERE id=$1`,
      [batch.id, take],
    );
    await client.query("INSERT INTO checkout_offset_allocations(offset_id,batch_id,ecot_units) VALUES($1,$2,$3)", [offsetId, batch.id, take]);
    remaining -= take;
  }
  return true;
}

export async function commitCheckoutOffset(merchant: CheckoutMerchant, input: {
  quoteToken: string; externalOrderId: string; customerEmail?: string;
}) {
  const graceDays = Math.max(0, Math.min(60, Number(process.env.CHECKOUT_OFFSET_COMMIT_GRACE_DAYS ?? 30)));
  const quote = verifyQuote(input.quoteToken, Date.now(), graceDays * 86_400_000);
  if (quote.m !== String(merchant.id)) throw httpError(403, "quoteToken pertence a outro lojista");

  return withTransaction(async (client) => {
    const existing = await client.query(
      "SELECT * FROM checkout_offsets WHERE merchant_id=$1 AND external_order_id=$2 FOR UPDATE",
      [merchant.id, input.externalOrderId],
    );
    if (existing.rows[0]) return { offset: existing.rows[0], idempotent: true };

    const inserted = await client.query(
      `INSERT INTO checkout_offsets(merchant_id,external_order_id,mode,status,kg_co2e,ecot_units,multiplier,price_brl,
         price_per_kg_brl,estimate,customer_email,settlement_month)
       VALUES($1,$2,$3,'committed',$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [merchant.id, input.externalOrderId, merchant.mode, quote.kg, quote.u, quote.x, quote.p, quote.ppk,
        JSON.stringify(quote.e), input.customerEmail ?? null, settlementMonth()],
    );
    const offset = inserted.rows[0];
    if (merchant.mode === "sandbox") return { offset, idempotent: false };

    // O lojista já cobrou o cliente: nunca recusamos o pedido por falta de estoque.
    // Sem saldo suficiente, o pedido fica em pending_allocation para a operação resolver.
    const allocated = await allocateUnits(client, offset.id, Number(offset.ecot_units));
    const status = allocated ? "allocated" : "pending_allocation";
    const updated = await client.query("UPDATE checkout_offsets SET status=$2,updated_at=NOW() WHERE id=$1 RETURNING *", [offset.id, status]);
    if (!allocated) console.warn(`[checkout-offset] pedido ${offset.id} sem saldo de ECOT; aguardando alocação`);
    return { offset: updated.rows[0], idempotent: false };
  });
}

export async function retryPendingAllocations(limit = 50): Promise<number> {
  const { rows } = await pool.query(
    "SELECT id FROM checkout_offsets WHERE status='pending_allocation' AND mode='live' ORDER BY created_at ASC LIMIT $1",
    [limit],
  );
  let done = 0;
  for (const row of rows as Array<{ id: string }>) {
    const ok = await withTransaction(async (client) => {
      const locked = await client.query("SELECT * FROM checkout_offsets WHERE id=$1 AND status='pending_allocation' FOR UPDATE", [row.id]);
      if (!locked.rows[0]) return false;
      if (!(await allocateUnits(client, row.id, Number(locked.rows[0].ecot_units)))) return false;
      await client.query("UPDATE checkout_offsets SET status='allocated',updated_at=NOW() WHERE id=$1", [row.id]);
      return true;
    });
    if (!ok) break;
    done += 1;
  }
  return done;
}

export async function cancelCheckoutOffset(merchant: CheckoutMerchant, externalOrderId: string) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      "SELECT * FROM checkout_offsets WHERE merchant_id=$1 AND external_order_id=$2 FOR UPDATE",
      [merchant.id, externalOrderId],
    );
    const offset = rows[0];
    if (!offset) throw httpError(404, "Pedido não encontrado");
    if (offset.status === "cancelled") return offset;
    if (offset.settled_at) throw httpError(409, "Pedido já faturado; trate como ajuste no próximo fechamento");
    const allocations = await client.query(
      "SELECT * FROM checkout_offset_allocations WHERE offset_id=$1 AND released_at IS NULL FOR UPDATE",
      [offset.id],
    );
    for (const allocation of allocations.rows as Array<{ id: string; batch_id: string; ecot_units: string }>) {
      await client.query(
        `UPDATE ecot_batches SET available_tokens=available_tokens+$2,
           status=CASE WHEN status='sold_out' THEN 'active' ELSE status END WHERE id=$1`,
        [allocation.batch_id, allocation.ecot_units],
      );
      await client.query("UPDATE checkout_offset_allocations SET released_at=NOW() WHERE id=$1", [allocation.id]);
    }
    const updated = await client.query(
      "UPDATE checkout_offsets SET status='cancelled',cancelled_at=NOW(),updated_at=NOW() WHERE id=$1 RETURNING *",
      [offset.id],
    );
    return updated.rows[0];
  });
}

export async function merchantSummary(merchant: CheckoutMerchant, month?: string) {
  const target = month && /^\d{4}-\d{2}$/.test(month) ? month : settlementMonth();
  const { rows } = await pool.query(
    `SELECT status, COUNT(*)::int AS orders, COALESCE(SUM(ecot_units),0)::bigint AS ecot_units,
            COALESCE(SUM(kg_co2e),0) AS kg_co2e, COALESCE(SUM(price_brl),0) AS price_brl
     FROM checkout_offsets WHERE merchant_id=$1 AND settlement_month=$2 GROUP BY status ORDER BY status`,
    [merchant.id, target],
  );
  return { month: target, mode: merchant.mode, byStatus: rows };
}

export async function publicCertificate(code: string) {
  if (!/^[0-9a-f-]{36}$/i.test(code)) return null;
  const { rows } = await pool.query(
    `SELECT o.certificate_code, o.mode, o.status, o.kg_co2e, o.ecot_units, o.multiplier, o.created_at,
            m.name AS merchant_name
     FROM checkout_offsets o JOIN checkout_merchants m ON m.id=o.merchant_id
     WHERE o.certificate_code=$1`,
    [code],
  );
  const offset = rows[0];
  if (!offset) return null;
  const projects = await pool.query(
    `SELECT p.name, p.registry, p.registry_id, p.vintage, p.location, SUM(a.ecot_units)::bigint AS ecot_units
     FROM checkout_offset_allocations a
     JOIN checkout_offsets o ON o.id=a.offset_id
     JOIN ecot_batches b ON b.id=a.batch_id
     JOIN carbon_projects p ON p.id=b.project_id
     WHERE o.certificate_code=$1 AND a.released_at IS NULL
     GROUP BY p.id ORDER BY p.name`,
    [code],
  );
  return { ...offset, claim: publicClaim(), projects: projects.rows };
}

const escapeHtml = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));

export function renderCertificateHtml(cert: NonNullable<Awaited<ReturnType<typeof publicCertificate>>>): string {
  const sandbox = cert.mode === "sandbox";
  const statusText: Record<string, string> = {
    allocated: "ECOT alocados a lote ambiental identificado",
    pending_allocation: "Em alocação — o lote será vinculado em breve",
    committed: sandbox ? "Pedido de teste (sandbox) — nenhum ECOT foi alocado" : "Registrado",
    cancelled: "Cancelado pelo lojista",
  };
  const projects = cert.projects.length
    ? cert.projects.map((p: Record<string, unknown>) => `<li><strong>${escapeHtml(p.name)}</strong> — ${escapeHtml(p.ecot_units)} ECOT · ${escapeHtml(p.registry)} ${escapeHtml(p.registry_id)}${p.vintage ? ` · safra ${escapeHtml(p.vintage)}` : ""}${p.location ? ` · ${escapeHtml(p.location)}` : ""}</li>`).join("")
    : "<li>Nenhum lote vinculado ainda.</li>";
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Certificado Checkout Verde · EcoTracker</title>
<style>body{font-family:system-ui,sans-serif;background:#f3f7f2;color:#123;margin:0;padding:32px}main{max-width:640px;margin:auto;background:#fff;border-radius:16px;padding:32px;box-shadow:0 8px 30px #0001}h1{margin:0 0 4px;color:#14532d}.big{font-size:40px;font-weight:700;color:#166534}.muted{color:#567;font-size:14px}.tag{display:inline-block;background:#fef3c7;color:#92400e;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600}li{margin:6px 0}</style></head>
<body><main>${sandbox ? '<span class="tag">TESTE · SANDBOX</span>' : ""}
<h1>Checkout Verde</h1><p class="muted">Pedido em ${escapeHtml(cert.merchant_name)} · ${escapeHtml(new Date(cert.created_at).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }))}</p>
<p class="big">${escapeHtml(cert.ecot_units)} ECOT</p>
<p>${escapeHtml(cert.claim.label)}: estimativa de ${escapeHtml(Number(cert.kg_co2e).toLocaleString("pt-BR", { maximumFractionDigits: 3 }))} kg CO₂e${Number(cert.multiplier) > 1 ? ` × ${escapeHtml(cert.multiplier)}` : ""}.</p>
<p><strong>Status:</strong> ${escapeHtml(statusText[cert.status] || cert.status)}</p>
<h3>Lastro</h3><ul>${projects}</ul>
<p class="muted">1 ECOT = 1 kg de CO₂e alocado a partir de um lote ambiental identificado. O ECOT é uma unidade interna de rastreabilidade; não é investimento, moeda, CBE ou CRVE. A aposentadoria no registro de origem é feita de forma coletiva e referenciada pelo EcoTracker.</p>
<p class="muted">Código: ${escapeHtml(cert.certificate_code)}</p></main></body></html>`;
}

export async function settlementReport(month: string) {
  const { rows } = await pool.query(
    `SELECT m.id AS merchant_id, m.name, m.billing_email, m.mode,
            COUNT(*) FILTER (WHERE o.status<>'cancelled')::int AS orders,
            COALESCE(SUM(o.ecot_units) FILTER (WHERE o.status<>'cancelled'),0)::bigint AS ecot_units,
            COALESCE(SUM(o.price_brl) FILTER (WHERE o.status<>'cancelled'),0) AS amount_due_brl,
            COUNT(*) FILTER (WHERE o.status='pending_allocation')::int AS pending_allocation,
            BOOL_AND(o.settled_at IS NOT NULL) FILTER (WHERE o.status<>'cancelled') AS settled
     FROM checkout_offsets o JOIN checkout_merchants m ON m.id=o.merchant_id
     WHERE o.settlement_month=$1 AND o.mode='live'
     GROUP BY m.id ORDER BY amount_due_brl DESC`,
    [month],
  );
  return rows;
}

export async function markSettled(merchantId: number, month: string, reference: string) {
  const { rowCount } = await pool.query(
    `UPDATE checkout_offsets SET settled_at=NOW(),settlement_reference=$3,updated_at=NOW()
     WHERE merchant_id=$1 AND settlement_month=$2 AND mode='live' AND status<>'cancelled' AND settled_at IS NULL`,
    [merchantId, month, reference],
  );
  return rowCount || 0;
}

let worker: NodeJS.Timeout | null = null;
export function startCheckoutOffsetWorker() {
  if (worker) return;
  worker = setInterval(() => {
    retryPendingAllocations().catch((error) => console.warn("[checkout-offset] retry failed", error));
  }, 10 * 60_000);
  worker.unref?.();
}

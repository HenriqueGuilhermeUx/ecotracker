import crypto from "node:crypto";
import { pool, withTransaction } from "./db.js";

export type EcotEnvironment = "live" | "test";

export type EcotPartnerContext = {
  partnerId: number;
  partnerPublicId: string;
  displayName: string;
  environment: EcotEnvironment;
  pricePerKgBrl: number;
  keyId: number;
};

const httpError = (status: number, message: string, code: string) => Object.assign(new Error(message), { status, code });

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Metodologia PROVISÓRIA de estimativa por pedido. Os fatores ficam em variáveis de ambiente
 * e precisam ser validados contra uma referência publicada antes do uso em produção
 * (ver docs/ecot-checkout.md). Quem já calcula as emissões (ex.: transportadora por CT-e)
 * deve enviar os kg diretamente (método "declared").
 */
export function estimationConfig() {
  return {
    version: process.env.ECOT_CHECKOUT_METHODOLOGY_VERSION || "provisional-2026-12",
    linehaulKgPerTonneKm: envNumber("ECOT_CHECKOUT_LINEHAUL_KGCO2E_PER_TKM", 0.1),
    lastMileKgPerParcel: envNumber("ECOT_CHECKOUT_LAST_MILE_KGCO2E_PER_PARCEL", 0.5),
  };
}

export const MAX_GRAMS_PER_ORDER = Math.round(envNumber("ECOT_CHECKOUT_MAX_KG_PER_ORDER", 10_000) * 1000);
const LOW_BALANCE_RATIO = 0.2;

// ---------------------------------------------------------------------------
// Chaves de API
// ---------------------------------------------------------------------------

export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey, "utf8").digest("hex");
}

/** Gera uma chave nova. O valor completo só é devolvido nesta chamada; o banco guarda o hash. */
export function generateApiKey(environment: EcotEnvironment): { rawKey: string; prefix: string; hash: string } {
  const secret = crypto.randomBytes(24).toString("base64url");
  const rawKey = `ecot_${environment}_${secret}`;
  return { rawKey, prefix: rawKey.slice(0, `ecot_${environment}_`.length + 6), hash: hashApiKey(rawKey) };
}

export function extractApiKey(headers: Record<string, string | string[] | undefined>): string | null {
  const direct = headers["x-ecot-key"];
  const fromHeader = Array.isArray(direct) ? direct[0] : direct;
  if (fromHeader?.trim()) return fromHeader.trim();
  const authorization = headers.authorization;
  const value = Array.isArray(authorization) ? authorization[0] : authorization;
  if (value?.startsWith("Bearer ecot_")) return value.slice(7).trim();
  return null;
}

export async function authenticatePartnerKey(rawKey: string): Promise<EcotPartnerContext | null> {
  if (!/^ecot_(live|test)_[A-Za-z0-9_-]{20,}$/.test(rawKey)) return null;
  const { rows } = await pool.query(
    `SELECT k.id AS key_id,k.environment,k.last_used_at,p.id AS partner_id,p.public_id,p.display_name,p.price_per_kg_brl,p.status
     FROM ecot_checkout_api_keys k JOIN ecot_checkout_partners p ON p.id=k.partner_id
     WHERE k.key_hash=$1 AND k.revoked_at IS NULL`,
    [hashApiKey(rawKey)],
  );
  const row = rows[0];
  if (!row || row.status !== "active") return null;
  // Atualiza o "último uso" no máximo a cada 5 minutos, para não gravar a cada requisição.
  if (!row.last_used_at || Date.now() - new Date(row.last_used_at).getTime() > 5 * 60_000) {
    await pool.query("UPDATE ecot_checkout_api_keys SET last_used_at=NOW() WHERE id=$1", [row.key_id]);
  }
  return {
    partnerId: Number(row.partner_id),
    partnerPublicId: String(row.public_id),
    displayName: String(row.display_name),
    environment: row.environment as EcotEnvironment,
    pricePerKgBrl: Number(row.price_per_kg_brl),
    keyId: Number(row.key_id),
  };
}

// ---------------------------------------------------------------------------
// Cálculo
// ---------------------------------------------------------------------------

export type CompensationInput =
  | { kg: number; weightKg?: undefined; distanceKm?: undefined }
  | { kg?: undefined; weightKg: number; distanceKm: number };

export function resolveGrams(input: CompensationInput): {
  grams: number;
  method: "declared" | "estimated";
  methodologyVersion: string | null;
  estimateInputs: Record<string, number | string>;
} {
  if (input.kg != null) {
    return { grams: Math.round(input.kg * 1000), method: "declared", methodologyVersion: null, estimateInputs: {} };
  }
  const config = estimationConfig();
  const weightKg = Number(input.weightKg);
  const distanceKm = Number(input.distanceKm);
  const linehaulKg = (weightKg / 1000) * distanceKm * config.linehaulKgPerTonneKm;
  const kg = linehaulKg + config.lastMileKgPerParcel;
  return {
    grams: Math.round(kg * 1000),
    method: "estimated",
    methodologyVersion: config.version,
    estimateInputs: {
      weightKg,
      distanceKm,
      linehaulKgPerTonneKm: config.linehaulKgPerTonneKm,
      lastMileKgPerParcel: config.lastMileKgPerParcel,
    },
  };
}

export function priceFor(grams: number, pricePerKgBrl: number): number {
  return Math.round((grams / 1000) * pricePerKgBrl * 10_000) / 10_000;
}

// ---------------------------------------------------------------------------
// Compensações
// ---------------------------------------------------------------------------

function publicUrl(): string {
  return (process.env.PUBLIC_APP_URL || process.env.PUBLIC_API_URL || "").replace(/\/$/, "");
}

export function receiptUrl(publicCode: string): string {
  return `${publicUrl()}/api/ecot/r/${publicCode}`;
}

function serializeCompensation(row: Record<string, unknown>) {
  const code = String(row.public_code);
  return {
    code,
    orderId: String(row.external_order_id),
    environment: row.environment,
    status: row.status,
    kg: Number(row.amount_g) / 1000,
    method: row.method,
    methodologyVersion: row.methodology_version ?? null,
    pricePerKgBrl: Number(row.price_per_kg_brl),
    amountBrl: Number(row.amount_brl),
    createdAt: row.created_at,
    voidedAt: row.voided_at ?? null,
    receiptUrl: receiptUrl(code),
    project: row.project_name == null ? undefined : {
      name: row.project_name,
      registry: row.registry,
      registryProjectId: row.registry_project_id,
      vintage: row.vintage ?? null,
      creditType: row.credit_type,
      retirementReference: row.retirement_reference,
      retiredAt: row.retired_at,
    },
  };
}

const COMPENSATION_SELECT = `
  SELECT c.*,p.project_name,p.registry,p.registry_project_id,p.vintage,p.credit_type,p.retirement_reference,p.retirement_url,
         p.retired_at,p.project_url
  FROM ecot_checkout_compensations c JOIN ecot_checkout_pools p ON p.id=c.pool_id`;

async function findCompensation(partner: EcotPartnerContext, orderId: string) {
  const { rows } = await pool.query(
    `${COMPENSATION_SELECT} WHERE c.partner_id=$1 AND c.environment=$2 AND c.external_order_id=$3`,
    [partner.partnerId, partner.environment, orderId],
  );
  return rows[0] as Record<string, unknown> | undefined;
}

export async function createCompensation(partner: EcotPartnerContext, orderId: string, input: CompensationInput) {
  const resolved = resolveGrams(input);
  if (resolved.grams < 1) throw httpError(422, "Quantidade de CO2e menor que 1 grama", "AMOUNT_TOO_SMALL");
  if (resolved.grams > MAX_GRAMS_PER_ORDER) {
    throw httpError(422, `Quantidade acima do limite por pedido (${MAX_GRAMS_PER_ORDER / 1000} kg)`, "AMOUNT_TOO_LARGE");
  }

  // Idempotência: o mesmo pedido sempre devolve a mesma compensação.
  const existing = await findCompensation(partner, orderId);
  if (existing) return idempotentResult(existing, resolved.grams);

  const amountBrl = priceFor(resolved.grams, partner.pricePerKgBrl);
  try {
    const created = await withTransaction(async (client) => {
      const poolResult = await client.query(
        `SELECT * FROM ecot_checkout_pools
         WHERE environment=$1 AND status='active' AND total_g-allocated_g >= $2
         ORDER BY retired_at, id LIMIT 1 FOR UPDATE`,
        [partner.environment, resolved.grams],
      );
      const lot = poolResult.rows[0];
      if (!lot) {
        throw httpError(409, "Saldo de créditos aposentados insuficiente. O EcoTracker foi avisado.", "INSUFFICIENT_RETIRED_BALANCE");
      }
      await client.query("UPDATE ecot_checkout_pools SET allocated_g=allocated_g+$2 WHERE id=$1", [lot.id, resolved.grams]);
      const inserted = await client.query(
        `INSERT INTO ecot_checkout_compensations(partner_id,pool_id,environment,external_order_id,amount_g,method,methodology_version,
           estimate_inputs,price_per_kg_brl,amount_brl)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) RETURNING id`,
        [partner.partnerId, lot.id, partner.environment, orderId, resolved.grams, resolved.method, resolved.methodologyVersion,
          JSON.stringify(resolved.estimateInputs), partner.pricePerKgBrl, amountBrl],
      );
      const remaining = Number(lot.total_g) - Number(lot.allocated_g) - resolved.grams;
      const crossedLow = remaining < Number(lot.total_g) * LOW_BALANCE_RATIO && !lot.low_balance_alerted_at;
      if (crossedLow) await client.query("UPDATE ecot_checkout_pools SET low_balance_alerted_at=NOW() WHERE id=$1", [lot.id]);
      return { id: Number(inserted.rows[0].id), lotCode: String(lot.public_code), crossedLow, remaining };
    });
    if (created.crossedLow) {
      console.warn(`[ecot-checkout] lote ${created.lotCode} abaixo de 20% do saldo (${created.remaining / 1000} kg restantes): repor estoque aposentado`);
    }
  } catch (error) {
    // Duas chamadas simultâneas para o mesmo pedido: a segunda perde no UNIQUE e devolve a primeira.
    if ((error as { code?: string }).code === "23505") {
      const raced = await findCompensation(partner, orderId);
      if (raced) return idempotentResult(raced, resolved.grams);
    }
    if ((error as { code?: string }).code === "INSUFFICIENT_RETIRED_BALANCE") {
      console.error(`[ecot-checkout] sem saldo aposentado para ${resolved.grams} g (${partner.environment}, parceiro ${partner.partnerPublicId})`);
    }
    throw error;
  }

  const row = await findCompensation(partner, orderId);
  if (!row) throw httpError(500, "Compensação criada mas não encontrada", "INTERNAL");
  return { created: true, compensation: serializeCompensation(row) };
}

function idempotentResult(row: Record<string, unknown>, requestedGrams: number) {
  if (row.status === "voided") {
    throw httpError(409, "Este pedido teve a compensação anulada e não pode ser compensado de novo", "ORDER_VOIDED");
  }
  if (Number(row.amount_g) !== requestedGrams) {
    throw httpError(409, "Este pedido já foi compensado com outra quantidade", "ORDER_ALREADY_COMPENSATED");
  }
  return { created: false, compensation: serializeCompensation(row) };
}

export async function getPartnerCompensation(partner: EcotPartnerContext, code: string) {
  const { rows } = await pool.query(
    `${COMPENSATION_SELECT} WHERE c.public_code::text=$1 AND c.partner_id=$2 AND c.environment=$3`,
    [code, partner.partnerId, partner.environment],
  );
  return rows[0] ? serializeCompensation(rows[0]) : null;
}

/**
 * Anula uma compensação (pedido cancelado ou devolvido) e devolve os gramas ao lote.
 * Só no mesmo mês civil (horário de Brasília), para não alterar um extrato já faturado.
 */
export async function voidCompensation(partner: EcotPartnerContext, code: string, reason: string | undefined) {
  await withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT c.*,
         date_trunc('month', c.created_at AT TIME ZONE 'America/Sao_Paulo') = date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo') AS same_month
       FROM ecot_checkout_compensations c
       WHERE c.public_code::text=$1 AND c.partner_id=$2 AND c.environment=$3 FOR UPDATE`,
      [code, partner.partnerId, partner.environment],
    );
    const row = rows[0];
    if (!row) throw httpError(404, "Compensação não encontrada", "NOT_FOUND");
    if (row.status === "voided") return;
    if (!row.same_month) {
      throw httpError(409, "Só é possível anular no mesmo mês da compensação; fale com o EcoTracker", "VOID_WINDOW_CLOSED");
    }
    await client.query(
      "UPDATE ecot_checkout_compensations SET status='voided',voided_at=NOW(),void_reason=$2 WHERE id=$1",
      [row.id, reason?.slice(0, 255) || null],
    );
    await client.query("UPDATE ecot_checkout_pools SET allocated_g=allocated_g-$2 WHERE id=$1", [row.pool_id, row.amount_g]);
  });
  return getPartnerCompensation(partner, code);
}

// ---------------------------------------------------------------------------
// Extrato mensal (base para faturamento)
// ---------------------------------------------------------------------------

export function parseMonth(month: string | undefined): string {
  if (month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return month;
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

export async function partnerStatement(partnerId: number, environment: EcotEnvironment, month: string) {
  const params = [partnerId, environment, `${month}-01`];
  const window = `c.partner_id=$1 AND c.environment=$2
    AND c.created_at >= ($3::date)::timestamp AT TIME ZONE 'America/Sao_Paulo'
    AND c.created_at < (($3::date) + INTERVAL '1 month')::timestamp AT TIME ZONE 'America/Sao_Paulo'`;
  const totals = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE status='compensated') AS orders,
            COALESCE(SUM(amount_g) FILTER (WHERE status='compensated'),0) AS grams,
            COALESCE(SUM(amount_brl) FILTER (WHERE status='compensated'),0) AS amount_brl,
            COUNT(*) FILTER (WHERE status='voided') AS voided
     FROM ecot_checkout_compensations c WHERE ${window}`,
    params,
  );
  const lines = await pool.query(
    `SELECT c.public_code,c.external_order_id,c.amount_g,c.amount_brl,c.status,c.method,c.created_at,p.project_name,p.retirement_reference
     FROM ecot_checkout_compensations c JOIN ecot_checkout_pools p ON p.id=c.pool_id
     WHERE ${window} ORDER BY c.created_at`,
    params,
  );
  const t = totals.rows[0];
  return {
    month,
    environment,
    orders: Number(t.orders),
    voided: Number(t.voided),
    kg: Number(t.grams) / 1000,
    amountBrl: Math.round(Number(t.amount_brl) * 100) / 100,
    lines: lines.rows.map((row) => ({
      code: String(row.public_code),
      orderId: String(row.external_order_id),
      kg: Number(row.amount_g) / 1000,
      amountBrl: Number(row.amount_brl),
      status: row.status,
      method: row.method,
      createdAt: row.created_at,
      project: row.project_name,
      retirementReference: row.retirement_reference,
    })),
  };
}

export function statementCsv(statement: Awaited<ReturnType<typeof partnerStatement>>): string {
  const esc = (value: unknown) => {
    const text = value instanceof Date ? value.toISOString() : String(value ?? "");
    return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const header = ["codigo", "pedido", "kg_co2e", "valor_brl", "status", "metodo", "criado_em", "projeto", "aposentadoria"];
  const rows = statement.lines.map((line) => [line.code, line.orderId, line.kg, line.amountBrl, line.status, line.method,
    line.createdAt, line.project, line.retirementReference].map(esc).join(","));
  return [header.join(","), ...rows].join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Comprovante público
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function publicReceipt(code: string) {
  if (!UUID_RE.test(code)) return null;
  const { rows } = await pool.query(
    `SELECT c.public_code,c.environment,c.status,c.amount_g,c.method,c.methodology_version,c.created_at,c.voided_at,
            pa.display_name,p.project_name,p.registry,p.registry_project_id,p.project_url,p.vintage,p.credit_type,
            p.retirement_reference,p.retirement_url,p.retired_at
     FROM ecot_checkout_compensations c
       JOIN ecot_checkout_pools p ON p.id=c.pool_id
       JOIN ecot_checkout_partners pa ON pa.id=c.partner_id
     WHERE c.public_code=$1::uuid`,
    [code],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    code: String(row.public_code),
    test: row.environment === "test",
    status: row.status as "compensated" | "voided",
    kg: Number(row.amount_g) / 1000,
    method: row.method as "declared" | "estimated",
    methodologyVersion: row.methodology_version ?? null,
    createdAt: row.created_at as Date,
    voidedAt: (row.voided_at ?? null) as Date | null,
    partner: String(row.display_name),
    project: {
      name: String(row.project_name),
      registry: String(row.registry),
      registryProjectId: String(row.registry_project_id),
      projectUrl: (row.project_url ?? null) as string | null,
      vintage: (row.vintage ?? null) as string | null,
      creditType: String(row.credit_type),
      retirementReference: String(row.retirement_reference),
      retirementUrl: (row.retirement_url ?? null) as string | null,
      retiredAt: row.retired_at as Date,
    },
  };
}

const escapeHtml = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char] as string
));

const safeHttpsUrl = (value: string | null) => (value && /^https:\/\//i.test(value) ? value : null);

const formatKg = (kg: number) => kg.toLocaleString("pt-BR", { minimumFractionDigits: kg < 10 ? 2 : 0, maximumFractionDigits: 3 });
const formatDate = (value: Date | string) => new Date(value).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });

const CREDIT_TYPE_LABEL: Record<string, string> = {
  removal: "Remoção de carbono",
  avoidance: "Redução ou emissão evitada",
  mixed: "Remoção e redução",
};

export function receiptHtml(receipt: NonNullable<Awaited<ReturnType<typeof publicReceipt>>>): string {
  const retirementLink = safeHttpsUrl(receipt.project.retirementUrl);
  const projectLink = safeHttpsUrl(receipt.project.projectUrl);
  const voided = receipt.status === "voided";
  const banner = receipt.test
    ? `<p class="flag">AMBIENTE DE TESTE — este comprovante não representa compensação real.</p>`
    : voided
      ? `<p class="flag">COMPENSAÇÃO ANULADA em ${escapeHtml(formatDate(receipt.voidedAt || receipt.createdAt))} (pedido cancelado ou devolvido).</p>`
      : "";
  const methodNote = receipt.method === "estimated"
    ? `Quantidade estimada pelo EcoTracker a partir do peso e da distância da entrega (metodologia ${escapeHtml(receipt.methodologyVersion || "")}).`
    : `Quantidade informada por ${escapeHtml(receipt.partner)}.`;

  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Comprovante ECOT — ${escapeHtml(formatKg(receipt.kg))} kg de CO₂e</title>
<style>
body{margin:0;background:#f4f6f3;color:#17231b;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:560px;margin:32px auto;background:#fff;border-radius:16px;padding:28px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h1{font-size:15px;letter-spacing:.06em;text-transform:uppercase;color:#3d6b4a;margin:0 0 8px}
.kg{font-size:40px;font-weight:700;margin:0}.kg small{font-size:18px;font-weight:500;color:#4b5a50}
.lead{margin:4px 0 20px;color:#4b5a50}
dl{display:grid;grid-template-columns:auto 1fr;gap:6px 16px;margin:0 0 20px}dt{color:#66736a}dd{margin:0;word-break:break-word}
a{color:#1f6b3a}.flag{background:#fff4d6;border:1px solid #f0d78c;border-radius:8px;padding:10px 12px;font-weight:600}
.note{font-size:13px;color:#66736a;border-top:1px solid #e3e8e3;padding-top:14px}
</style></head><body><main>
<h1>Comprovante de compensação ECOT</h1>
${banner}
<p class="kg">${escapeHtml(formatKg(receipt.kg))} <small>kg de CO₂e</small></p>
<p class="lead">${voided ? "Esta compensação foi anulada." : `Compensados por ${escapeHtml(receipt.partner)} em ${escapeHtml(formatDate(receipt.createdAt))}.`}</p>
<dl>
<dt>Projeto</dt><dd>${projectLink ? `<a href="${escapeHtml(projectLink)}" rel="noopener">${escapeHtml(receipt.project.name)}</a>` : escapeHtml(receipt.project.name)}</dd>
<dt>Registro</dt><dd>${escapeHtml(receipt.project.registry)} · ${escapeHtml(receipt.project.registryProjectId)}</dd>
<dt>Tipo de crédito</dt><dd>${escapeHtml(CREDIT_TYPE_LABEL[receipt.project.creditType] || receipt.project.creditType)}</dd>
${receipt.project.vintage ? `<dt>Safra</dt><dd>${escapeHtml(receipt.project.vintage)}</dd>` : ""}
<dt>Aposentadoria</dt><dd>${retirementLink ? `<a href="${escapeHtml(retirementLink)}" rel="noopener">${escapeHtml(receipt.project.retirementReference)}</a>` : escapeHtml(receipt.project.retirementReference)} · ${escapeHtml(formatDate(receipt.project.retiredAt))}</dd>
<dt>Código</dt><dd>${escapeHtml(receipt.code)}</dd>
</dl>
<p class="note">${methodNote} Os créditos foram aposentados no registro de origem antes desta alocação; esta quantidade é uma fração desse lote e não volta a ser usada. O ECOT é um comprovante de alocação, não um crédito de carbono, valor mobiliário ou ativo negociável.</p>
</main></body></html>`;
}

// ---------------------------------------------------------------------------
// Administração
// ---------------------------------------------------------------------------

export async function adminOverview() {
  const partners = await pool.query(
    `SELECT p.public_id,p.name,p.display_name,p.contact_email,p.price_per_kg_brl,p.status,p.created_at,
       (SELECT COUNT(*) FROM ecot_checkout_api_keys k WHERE k.partner_id=p.id AND k.revoked_at IS NULL) AS active_keys,
       COALESCE((SELECT SUM(amount_g) FROM ecot_checkout_compensations c WHERE c.partner_id=p.id AND c.environment='live' AND c.status='compensated'),0) AS live_grams
     FROM ecot_checkout_partners p ORDER BY p.created_at DESC`,
  );
  const pools = await pool.query(
    `SELECT public_code,environment,registry,project_name,registry_project_id,vintage,credit_type,retirement_reference,retired_at,
       total_g,allocated_g,cost_brl,status,created_at
     FROM ecot_checkout_pools ORDER BY environment, status, retired_at`,
  );
  return {
    partners: partners.rows.map((row) => ({
      publicId: row.public_id,
      name: row.name,
      displayName: row.display_name,
      contactEmail: row.contact_email,
      pricePerKgBrl: Number(row.price_per_kg_brl),
      status: row.status,
      activeKeys: Number(row.active_keys),
      liveKgCompensated: Number(row.live_grams) / 1000,
      createdAt: row.created_at,
    })),
    pools: pools.rows.map((row) => {
      const total = Number(row.total_g);
      const remaining = total - Number(row.allocated_g);
      return {
        publicCode: row.public_code,
        environment: row.environment,
        registry: row.registry,
        projectName: row.project_name,
        registryProjectId: row.registry_project_id,
        vintage: row.vintage,
        creditType: row.credit_type,
        retirementReference: row.retirement_reference,
        retiredAt: row.retired_at,
        totalKg: total / 1000,
        remainingKg: remaining / 1000,
        lowBalance: row.status === "active" && remaining < total * LOW_BALANCE_RATIO,
        costBrl: row.cost_brl == null ? null : Number(row.cost_brl),
        status: row.status,
      };
    }),
  };
}

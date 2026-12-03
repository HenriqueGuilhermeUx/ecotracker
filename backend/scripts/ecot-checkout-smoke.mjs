// Guardas estáticas do ECOT Checkout (rodam sem banco nem dependências).
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");
const db = read("../src/ecot-checkout-db.ts");
const service = read("../src/ecot-checkout.ts");
const routes = read("../src/ecot-checkout-routes.ts");
const hook = read("../src/market-hook.ts");
const auth = read("../src/auth.ts");
const commerce = read("../src/commerce-service.ts");

// Lastro: nunca alocar além do aposentado; live exige evidência; um pedido = uma compensação.
assert.match(db, /CHECK \(allocated_g <= total_g\)/);
assert.match(db, /ecot_pool_live_needs_evidence/);
assert.match(db, /UNIQUE \(partner_id, environment, external_order_id\)/);
assert.match(db, /guard_ecot_checkout_environment/);

// ECOT de checkout não é ativo: sem carteira, sem blockchain, sem transferência.
for (const source of [db, service, routes]) {
  assert.doesNotMatch(source, /wallet|registerBatchOnChain|transfer\(/i);
}

// Chaves guardadas só como hash; valor completo devolvido uma única vez.
assert.match(db, /key_hash CHAR\(64\) NOT NULL UNIQUE/);
assert.doesNotMatch(db, /api_key TEXT|raw_key/i);
assert.match(routes, /não será exibida de novo/);

// Nenhuma rota compra ou aposenta créditos.
assert.doesNotMatch(routes, /createCarbonmarkOrder|createCarbonmarkQuote|beginPayment/);
assert.match(routes, /Nada aqui compra ou aposenta créditos/);

// Comprovante público sem dados pessoais do comprador.
const receiptSource = service.slice(service.indexOf("export async function publicReceipt"), service.indexOf("const escapeHtml"));
assert.ok(receiptSource.length > 200, "publicReceipt não encontrado");
assert.doesNotMatch(receiptSource, /email|cpf|customer/i);

// Registro no servidor.
assert.match(hook, /initEcotCheckoutDb/);
assert.match(hook, /registerEcotCheckoutRoutes/);

// Segurança herdada: segredo JWT obrigatório em produção; webhook confere valor pago.
assert.match(auth, /JWT_SECRET é obrigatório em produção/);
assert.match(commerce, /payment\.amount_mismatch/);

console.log("ECOT Checkout static smoke OK");

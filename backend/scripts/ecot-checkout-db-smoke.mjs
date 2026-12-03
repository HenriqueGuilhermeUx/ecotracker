// Teste de integração do ECOT Checkout contra PostgreSQL real.
// Roda no CI depois do build: node scripts/ecot-checkout-db-smoke.mjs (cwd = backend, DATABASE_URL definido).
import assert from "node:assert/strict";
import { pool } from "../dist/db.js";
import { initEcotCheckoutDb } from "../dist/ecot-checkout-db.js";
import {
  authenticatePartnerKey,
  createCompensation,
  generateApiKey,
  partnerStatement,
  parseMonth,
  publicReceipt,
  receiptHtml,
  voidCompensation,
} from "../dist/ecot-checkout.js";

const expectError = async (promise, code) => {
  try {
    await promise;
  } catch (error) {
    assert.equal(error.code, code, `esperava ${code}, veio ${error.code}: ${error.message}`);
    return;
  }
  assert.fail(`esperava erro ${code}`);
};

try {
  await initEcotCheckoutDb();
  await initEcotCheckoutDb(); // idempotente

  const suffix = Date.now().toString(36);
  const partner = await pool.query(
    "INSERT INTO ecot_checkout_partners(name,display_name,contact_email) VALUES($1,$1,'smoke@example.com') RETURNING id",
    [`Smoke ${suffix}`],
  );
  const partnerId = partner.rows[0].id;

  // Lote live sem link de aposentadoria é recusado pelo banco.
  await assert.rejects(pool.query(
    `INSERT INTO ecot_checkout_pools(environment,registry,project_name,registry_project_id,credit_type,retirement_reference,
       retirement_serials,retired_at,total_g) VALUES('live','Verra','X','1','avoidance',$1,'S',NOW(),1000)`, [`R-${suffix}`],
  ));

  // Lote de teste com 5 kg.
  await pool.query(
    `INSERT INTO ecot_checkout_pools(environment,registry,project_name,registry_project_id,credit_type,retirement_reference,
       retirement_serials,retired_at,total_g) VALUES('test','Teste','Projeto Smoke','T-1','removal',$1,'S-1',NOW()-INTERVAL '1 day',5000)`,
    [`RT-${suffix}`],
  );

  const key = generateApiKey("test");
  await pool.query(
    "INSERT INTO ecot_checkout_api_keys(partner_id,environment,key_prefix,key_hash) VALUES($1,'test',$2,$3)",
    [partnerId, key.prefix, key.hash],
  );
  const ctx = await authenticatePartnerKey(key.rawKey);
  assert.ok(ctx, "chave válida deve autenticar");
  assert.equal(ctx.environment, "test");
  assert.equal(await authenticatePartnerKey(key.rawKey.slice(0, -1) + "x"), null, "chave errada não autentica");

  // Cria e repete (idempotência).
  const first = await createCompensation(ctx, `pedido-${suffix}`, { kg: 2.4 });
  assert.equal(first.created, true);
  assert.equal(first.compensation.kg, 2.4);
  assert.equal(first.compensation.amountBrl, 0.6);
  const again = await createCompensation(ctx, `pedido-${suffix}`, { kg: 2.4 });
  assert.equal(again.created, false);
  assert.equal(again.compensation.code, first.compensation.code);
  await expectError(createCompensation(ctx, `pedido-${suffix}`, { kg: 1 }), "ORDER_ALREADY_COMPENSATED");

  // Saldo: restam 2,6 kg; pedir 3 kg falha sem tocar no lote.
  await expectError(createCompensation(ctx, `grande-${suffix}`, { kg: 3 }), "INSUFFICIENT_RETIRED_BALANCE");

  // Corrida: 5 chamadas simultâneas para o mesmo pedido geram uma única compensação.
  const raced = await Promise.all(Array.from({ length: 5 }, () => createCompensation(ctx, `corrida-${suffix}`, { kg: 0.5 })));
  assert.equal(new Set(raced.map((r) => r.compensation.code)).size, 1);
  assert.equal(raced.filter((r) => r.created).length, 1);

  const lot = await pool.query("SELECT allocated_g FROM ecot_checkout_pools WHERE retirement_reference=$1", [`RT-${suffix}`]);
  assert.equal(Number(lot.rows[0].allocated_g), 2900, "lote deve ter 2,4 + 0,5 kg alocados");

  // Comprovante público.
  const receipt = await publicReceipt(first.compensation.code);
  assert.ok(receipt && receipt.test === true);
  assert.match(receiptHtml(receipt), /AMBIENTE DE TESTE/);
  assert.equal(await publicReceipt("nao-e-uuid"), null);

  // Anulação devolve os gramas e bloqueia nova compensação do mesmo pedido.
  const voided = await voidCompensation(ctx, first.compensation.code, "pedido devolvido");
  assert.equal(voided.status, "voided");
  const after = await pool.query("SELECT allocated_g FROM ecot_checkout_pools WHERE retirement_reference=$1", [`RT-${suffix}`]);
  assert.equal(Number(after.rows[0].allocated_g), 500);
  await expectError(createCompensation(ctx, `pedido-${suffix}`, { kg: 2.4 }), "ORDER_VOIDED");

  // Extrato do mês conta só as compensações válidas.
  const statement = await partnerStatement(ctx.partnerId, "test", parseMonth(undefined));
  assert.equal(statement.orders, 1);
  assert.equal(statement.voided, 1);
  assert.equal(statement.kg, 0.5);

  // Parceiro suspenso perde acesso.
  await pool.query("UPDATE ecot_checkout_partners SET status='suspended' WHERE id=$1", [partnerId]);
  assert.equal(await authenticatePartnerKey(key.rawKey), null);

  console.log("ECOT Checkout DB smoke OK");
} finally {
  await pool.end();
}

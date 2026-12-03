// Checkout Verde: cálculo, preço e segurança da integração.
// Rodar após `npm run build` (usa dist/) ou com tsx apontando CHECKOUT_SMOKE_SRC=1.
import assert from "node:assert/strict";
import fs from "node:fs";

const base = process.env.CHECKOUT_SMOKE_SRC ? "../src/" : "../dist/";
const ext = process.env.CHECKOUT_SMOKE_SRC ? ".ts" : ".js";
const emissions = await import(new URL(`${base}checkout-offset-emissions${ext}`, import.meta.url).href);
const { estimateFreightEmissions, priceOffset, ufFromCep, haversineKm, valhallaRouteKm } = emissions;

// CEP → UF
assert.equal(ufFromCep("01310-100"), "SP");
assert.equal(ufFromCep("30140071"), "MG");
assert.equal(ufFromCep("88010-000"), "SC");
assert.equal(ufFromCep("70040-010"), "DF");
assert.equal(ufFromCep("69301-000"), "RR");
assert.equal(ufFromCep("1234"), null);

// Distância SP–Florianópolis ~ 490 km em linha reta
const spFloripa = haversineKm({ lat: -23.55, lon: -46.63 }, { lat: -27.6, lon: -48.55 });
assert.ok(spFloripa > 450 && spFloripa < 530, `haversine ${spFloripa}`);

// Pacote de 2 kg SP → SC por rodovia
const est = await estimateFreightEmissions({ weightKg: 2, originCep: "01310-100", destinationCep: "88010-000" });
assert.equal(est.distanceSource, "cep_uf_centroid");
assert.equal(est.originUf, "SP");
assert.equal(est.destinationUf, "SC");
const expectedMain = 0.002 * est.distanceKm * 0.107;
assert.ok(Math.abs(est.mainLegKgCO2e - expectedMain) < 0.001, "trecho principal = t × km × fator");
assert.ok(est.lastMileKgCO2e > 0, "última milha incluída");
assert.ok(est.kgCO2e > 0.1 && est.kgCO2e < 0.3, `kgCO2e ${est.kgCO2e}`);

// Mesma UF usa distância intraestadual, não zero
const same = await estimateFreightEmissions({ weightKg: 1, originCep: "01310-100", destinationCep: "13010-000" });
assert.equal(same.distanceKm, 120);

// Distância informada e pegada extra do produto
const informed = await estimateFreightEmissions({ weightKg: 1000, distanceKm: 100, extraKgCO2e: 5, lastMileKm: 0 });
assert.equal(informed.distanceSource, "informed");
assert.equal(informed.kgCO2e, Number((1 * 100 * 0.107 + 5).toFixed(4)));

// Entradas inválidas
await assert.rejects(() => estimateFreightEmissions({ weightKg: 0, distanceKm: 10 }), /weightKg/);
await assert.rejects(() => estimateFreightEmissions({ weightKg: 1 }), /Informe distanceKm/);

// Valhalla: usa a rota real quando configurado, cai para coordenadas se falhar
process.env.VALHALLA_URL = "http://valhalla.test";
const fakeFetch = async () => ({ ok: true, json: async () => ({ trip: { summary: { length: 612.4 } } }) });
assert.equal(await valhallaRouteKm({ lat: -23.5, lon: -46.6 }, { lat: -27.6, lon: -48.5 }, fakeFetch), 612.4);
const routed = await estimateFreightEmissions(
  { weightKg: 1, origin: { lat: -23.5, lon: -46.6 }, destination: { lat: -27.6, lon: -48.5 } }, fakeFetch);
assert.equal(routed.distanceSource, "valhalla");
const brokenFetch = async () => { throw new Error("offline"); };
const fallback = await estimateFreightEmissions(
  { weightKg: 1, origin: { lat: -23.5, lon: -46.6 }, destination: { lat: -27.6, lon: -48.5 } }, brokenFetch);
assert.equal(fallback.distanceSource, "coordinates");
delete process.env.VALHALLA_URL;

// Preço: sempre arredonda para cima, mínimo 1 ECOT, multiplicador limitado
assert.deepEqual(priceOffset(0.18, 0.15), { ecotUnits: 1, multiplier: 1, pricePerKgBrl: 0.15, priceBrl: 0.15 });
assert.equal(priceOffset(2.01, 0.1).ecotUnits, 3);
assert.equal(priceOffset(0.6, 0.1, 2).ecotUnits, 2);
assert.equal(priceOffset(1, 0.1, 9).multiplier, 1);
assert.equal(priceOffset(10, 0.333).priceBrl, 3.33);

// Integração: chave secreta só no servidor, CORS por allowlist, alocação com trava de linha
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
const service = read("../src/checkout-offset-service.ts");
const routes = read("../src/checkout-offset-routes.ts");
const hook = read("../src/market-hook.ts");
const widget = read("../../frontend/public/checkout-verde.js");
const woo = read("../../integrations/woocommerce/ecotracker-checkout-verde/ecotracker-checkout-verde.php");

assert.match(service, /FOR UPDATE OF b/);
assert.match(service, /timingSafeEqual/);
assert.match(service, /secret_key_hash/);
assert.match(service, /pending_allocation/);
assert.match(service, /CHECKOUT_OFFSET_CLAIM === "offset"/, "claim de compensação só com habilitação explícita");
assert.match(routes, /originAllowed/);
assert.match(routes, /requireAdmin/);
assert.match(routes, /requireMerchantSecret/);
assert.doesNotMatch(widget, /eco_sk_[A-Za-z0-9]/, "widget nunca contém chave secreta");
assert.match(widget, /text\/plain/);
assert.match(woo, /Bearer ' \. self::opt\('secret_key'\)/);
assert.doesNotMatch(woo, /checkout-verde\.js/, "plugin Woo cota no servidor, sem widget no navegador");
assert.match(hook, /initCheckoutOffsetDb/);
assert.match(hook, /registerCheckoutOffsetRoutes/);

console.log("Checkout Verde smoke OK");

// Checkout Verde — cálculo de pegada de frete (sem dependências externas).
//
// Método: kgCO2e = (peso em toneladas) × (distância em km) × (fator kgCO2e por t·km)
// para o trecho principal, somado ao trecho de última milha (van). Os fatores são
// configuráveis por variável de ambiente e devem ser revisados contra a tabela
// vigente (DESNZ/DEFRA "Freighting goods" ou GHG Protocol Brasil) antes de produção.

export type FreightMode = "road" | "air" | "van";

export type Coordinates = { lat: number; lon: number };

export type FreightInput = {
  weightKg: number;
  distanceKm?: number;
  originCep?: string;
  destinationCep?: string;
  origin?: Coordinates;
  destination?: Coordinates;
  mode?: FreightMode;
  lastMileKm?: number;
  /** Pegada do produto informada pelo lojista (ex.: ACV do item), somada ao frete. */
  extraKgCO2e?: number;
};

export type DistanceSource = "informed" | "valhalla" | "coordinates" | "cep_uf_centroid";

export type FreightEstimate = {
  kgCO2e: number;
  mainLegKgCO2e: number;
  lastMileKgCO2e: number;
  extraKgCO2e: number;
  distanceKm: number;
  distanceSource: DistanceSource;
  originUf?: string;
  destinationUf?: string;
  mode: FreightMode;
  factors: { mainLegKgPerTkm: number; lastMileKgPerTkm: number; roadDetourFactor: number };
  methodology: string;
};

const envNumber = (key: string, fallback: number) => {
  const value = Number(process.env[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

export function emissionFactors() {
  return {
    road: envNumber("CHECKOUT_OFFSET_FACTOR_ROAD_KG_TKM", 0.107),
    air: envNumber("CHECKOUT_OFFSET_FACTOR_AIR_KG_TKM", 1.13),
    van: envNumber("CHECKOUT_OFFSET_FACTOR_VAN_KG_TKM", 0.6),
    roadDetourFactor: envNumber("CHECKOUT_OFFSET_ROAD_DETOUR_FACTOR", 1.3),
    defaultLastMileKm: envNumber("CHECKOUT_OFFSET_LAST_MILE_KM", 15),
  };
}

// Faixas de CEP por UF (Correios). Usadas só como fallback de distância.
const CEP_RANGES: Array<[number, number, string]> = [
  [1000, 19999, "SP"], [20000, 28999, "RJ"], [29000, 29999, "ES"], [30000, 39999, "MG"],
  [40000, 48999, "BA"], [49000, 49999, "SE"], [50000, 56999, "PE"], [57000, 57999, "AL"],
  [58000, 58999, "PB"], [59000, 59999, "RN"], [60000, 63999, "CE"], [64000, 64999, "PI"],
  [65000, 65999, "MA"], [66000, 68899, "PA"], [68900, 68999, "AP"], [69000, 69299, "AM"],
  [69300, 69399, "RR"], [69400, 69899, "AM"], [69900, 69999, "AC"], [70000, 72799, "DF"],
  [72800, 72999, "GO"], [73000, 73699, "DF"], [73700, 76799, "GO"], [76800, 76999, "RO"],
  [77000, 77999, "TO"], [78000, 78899, "MT"], [79000, 79999, "MS"], [80000, 87999, "PR"],
  [88000, 89999, "SC"], [90000, 99999, "RS"],
];

// Coordenadas aproximadas das capitais (centroide logístico da UF).
const UF_CAPITALS: Record<string, Coordinates> = {
  AC: { lat: -9.97, lon: -67.81 }, AL: { lat: -9.65, lon: -35.73 }, AP: { lat: 0.03, lon: -51.07 },
  AM: { lat: -3.12, lon: -60.02 }, BA: { lat: -12.97, lon: -38.5 }, CE: { lat: -3.73, lon: -38.52 },
  DF: { lat: -15.79, lon: -47.88 }, ES: { lat: -20.32, lon: -40.34 }, GO: { lat: -16.68, lon: -49.25 },
  MA: { lat: -2.53, lon: -44.3 }, MT: { lat: -15.6, lon: -56.1 }, MS: { lat: -20.44, lon: -54.65 },
  MG: { lat: -19.92, lon: -43.94 }, PA: { lat: -1.46, lon: -48.5 }, PB: { lat: -7.12, lon: -34.86 },
  PR: { lat: -25.43, lon: -49.27 }, PE: { lat: -8.05, lon: -34.88 }, PI: { lat: -5.09, lon: -42.8 },
  RJ: { lat: -22.91, lon: -43.17 }, RN: { lat: -5.79, lon: -35.21 }, RS: { lat: -30.03, lon: -51.23 },
  RO: { lat: -8.76, lon: -63.9 }, RR: { lat: 2.82, lon: -60.67 }, SC: { lat: -27.6, lon: -48.55 },
  SP: { lat: -23.55, lon: -46.63 }, SE: { lat: -10.91, lon: -37.07 }, TO: { lat: -10.18, lon: -48.33 },
};

export function normalizeCep(value: string | undefined): string | null {
  const digits = String(value || "").replace(/\D/g, "");
  return digits.length === 8 ? digits : null;
}

export function ufFromCep(value: string | undefined): string | null {
  const cep = normalizeCep(value);
  if (!cep) return null;
  const prefix = Number(cep.slice(0, 5));
  const match = CEP_RANGES.find(([start, end]) => prefix >= start && prefix <= end);
  return match ? match[2] : null;
}

export function haversineKm(a: Coordinates, b: Coordinates): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

const validCoordinates = (value?: Coordinates): value is Coordinates =>
  Boolean(value && Number.isFinite(value.lat) && Number.isFinite(value.lon) && Math.abs(value.lat) <= 90 && Math.abs(value.lon) <= 180);

/** Distância rodoviária real via Valhalla (opcional, VALHALLA_URL). Retorna null se indisponível. */
export async function valhallaRouteKm(origin: Coordinates, destination: Coordinates, fetchImpl: typeof fetch = fetch): Promise<number | null> {
  const base = process.env.VALHALLA_URL;
  if (!base) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const response = await fetchImpl(`${base.replace(/\/$/, "")}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        locations: [{ lat: origin.lat, lon: origin.lon }, { lat: destination.lat, lon: destination.lon }],
        costing: "truck",
        units: "kilometers",
        directions_type: "none",
      }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const body = await response.json() as { trip?: { summary?: { length?: number } } };
    const length = Number(body.trip?.summary?.length);
    return Number.isFinite(length) && length > 0 ? length : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export class FreightInputError extends Error {
  status = 400;
}

export async function resolveDistance(input: FreightInput, fetchImpl?: typeof fetch): Promise<{
  distanceKm: number; source: DistanceSource; originUf?: string; destinationUf?: string;
}> {
  const { roadDetourFactor } = emissionFactors();
  if (input.distanceKm != null) {
    if (!Number.isFinite(input.distanceKm) || input.distanceKm < 0 || input.distanceKm > 20000) {
      throw new FreightInputError("distanceKm inválido");
    }
    return { distanceKm: input.distanceKm, source: "informed" };
  }
  if (validCoordinates(input.origin) && validCoordinates(input.destination)) {
    const routed = await valhallaRouteKm(input.origin, input.destination, fetchImpl);
    if (routed != null) return { distanceKm: routed, source: "valhalla" };
    return { distanceKm: haversineKm(input.origin, input.destination) * roadDetourFactor, source: "coordinates" };
  }
  const originUf = ufFromCep(input.originCep);
  const destinationUf = ufFromCep(input.destinationCep);
  if (originUf && destinationUf) {
    const straight = haversineKm(UF_CAPITALS[originUf], UF_CAPITALS[destinationUf]);
    // Mesma UF: assume deslocamento intraestadual médio em vez de zero.
    const intraState = envNumber("CHECKOUT_OFFSET_INTRA_STATE_KM", 120);
    const distanceKm = originUf === destinationUf ? intraState : straight * roadDetourFactor;
    return { distanceKm, source: "cep_uf_centroid", originUf, destinationUf };
  }
  throw new FreightInputError("Informe distanceKm, coordenadas de origem/destino ou CEPs válidos");
}

const round = (value: number, digits = 4) => Number(value.toFixed(digits));

export async function estimateFreightEmissions(input: FreightInput, fetchImpl?: typeof fetch): Promise<FreightEstimate> {
  if (!Number.isFinite(input.weightKg) || input.weightKg <= 0 || input.weightKg > 30000) {
    throw new FreightInputError("weightKg deve ser maior que zero");
  }
  const extra = input.extraKgCO2e == null ? 0 : Number(input.extraKgCO2e);
  if (!Number.isFinite(extra) || extra < 0 || extra > 100000) throw new FreightInputError("extraKgCO2e inválido");
  const mode: FreightMode = input.mode || "road";
  const factors = emissionFactors();
  const distance = await resolveDistance(input, fetchImpl);
  const tonnes = input.weightKg / 1000;
  const mainLegFactor = factors[mode];
  const lastMileKm = input.lastMileKm == null ? factors.defaultLastMileKm : Math.max(0, Math.min(500, Number(input.lastMileKm) || 0));
  const mainLeg = tonnes * distance.distanceKm * mainLegFactor;
  const lastMile = mode === "van" ? 0 : tonnes * lastMileKm * factors.van;
  return {
    kgCO2e: round(mainLeg + lastMile + extra),
    mainLegKgCO2e: round(mainLeg),
    lastMileKgCO2e: round(lastMile),
    extraKgCO2e: round(extra),
    distanceKm: round(distance.distanceKm, 1),
    distanceSource: distance.source,
    originUf: distance.originUf,
    destinationUf: distance.destinationUf,
    mode,
    factors: { mainLegKgPerTkm: mainLegFactor, lastMileKgPerTkm: factors.van, roadDetourFactor: factors.roadDetourFactor },
    methodology: "peso(t) × distância(km) × fator(kgCO2e/t·km) + última milha em van; fatores de referência configuráveis",
  };
}

export type OffsetPrice = {
  ecotUnits: number;
  multiplier: number;
  pricePerKgBrl: number;
  priceBrl: number;
};

/**
 * 1 ECOT = 1 kg CO2e. Arredonda para cima (nunca compensa menos que o estimado)
 * e aplica o multiplicador escolhido pelo cliente (1x, 2x "clima positivo" etc.).
 */
export function priceOffset(kgCO2e: number, pricePerKgBrl: number, multiplier = 1): OffsetPrice {
  const safeMultiplier = [1, 2, 3].includes(multiplier) ? multiplier : 1;
  const ecotUnits = Math.max(1, Math.ceil(kgCO2e * safeMultiplier));
  const priceBrl = Math.ceil(ecotUnits * pricePerKgBrl * 100) / 100;
  return { ecotUnits, multiplier: safeMultiplier, pricePerKgBrl, priceBrl };
}

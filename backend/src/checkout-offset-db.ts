import { pool } from "./db.js";

// Checkout Verde: lojistas parceiros oferecem a compensação no checkout deles.
// O lojista cobra o cliente final; o EcoTracker aloca ECOT por pedido e fatura
// o lojista no fechamento mensal (sem pagamento ao vivo nesta trilha).
export async function initCheckoutOffsetDb(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS checkout_merchants (
      id BIGSERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      legal_document VARCHAR(30),
      billing_email VARCHAR(320) NOT NULL,
      public_key VARCHAR(80) NOT NULL UNIQUE,
      secret_key_hash VARCHAR(64) NOT NULL UNIQUE,
      secret_key_hint VARCHAR(12) NOT NULL,
      allowed_origins TEXT[] NOT NULL DEFAULT '{}',
      mode VARCHAR(10) NOT NULL DEFAULT 'sandbox' CHECK (mode IN ('sandbox','live')),
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','closed')),
      price_per_kg_brl NUMERIC(12,4) CHECK (price_per_kg_brl IS NULL OR price_per_kg_brl > 0),
      platform VARCHAR(40),
      notes TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS checkout_offsets (
      id BIGSERIAL PRIMARY KEY,
      certificate_code UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
      merchant_id BIGINT NOT NULL REFERENCES checkout_merchants(id),
      external_order_id VARCHAR(120) NOT NULL,
      mode VARCHAR(10) NOT NULL CHECK (mode IN ('sandbox','live')),
      status VARCHAR(30) NOT NULL DEFAULT 'committed'
        CHECK (status IN ('committed','allocated','pending_allocation','cancelled')),
      kg_co2e NUMERIC(14,4) NOT NULL CHECK (kg_co2e >= 0),
      ecot_units BIGINT NOT NULL CHECK (ecot_units > 0),
      multiplier SMALLINT NOT NULL DEFAULT 1,
      price_brl NUMERIC(14,2) NOT NULL CHECK (price_brl >= 0),
      price_per_kg_brl NUMERIC(12,4) NOT NULL,
      estimate JSONB NOT NULL DEFAULT '{}'::jsonb,
      customer_email VARCHAR(320),
      settlement_month CHAR(7) NOT NULL,
      settled_at TIMESTAMPTZ,
      settlement_reference VARCHAR(120),
      cancelled_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(merchant_id, external_order_id)
    );

    CREATE TABLE IF NOT EXISTS checkout_offset_allocations (
      id BIGSERIAL PRIMARY KEY,
      offset_id BIGINT NOT NULL REFERENCES checkout_offsets(id) ON DELETE CASCADE,
      batch_id BIGINT NOT NULL REFERENCES ecot_batches(id),
      ecot_units BIGINT NOT NULL CHECK (ecot_units > 0),
      released_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS checkout_offsets_settlement_idx
      ON checkout_offsets(merchant_id, settlement_month, status);
    CREATE INDEX IF NOT EXISTS checkout_offsets_pending_idx
      ON checkout_offsets(status, created_at) WHERE status='pending_allocation';
    CREATE INDEX IF NOT EXISTS checkout_offset_allocations_offset_idx
      ON checkout_offset_allocations(offset_id);
  `);
}

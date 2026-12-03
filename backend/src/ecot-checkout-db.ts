import { pool } from "./db.js";

/**
 * ECOT Checkout — compensação por pedido para parceiros (lojas, plataformas, transportadoras).
 *
 * Invariantes garantidas pelo banco:
 * - um pedido do parceiro gera no máximo uma compensação por ambiente (UNIQUE);
 * - um lote nunca aloca mais gramas do que foram aposentadas (CHECK allocated_g <= total_g);
 * - lotes "live" exigem referência e link da aposentadoria no registro de origem;
 * - compensações de teste só usam lotes de teste, e vice-versa (trigger).
 *
 * Unidade interna: gramas de CO2e (BIGINT), para não acumular erro de ponto flutuante.
 */
export async function initEcotCheckoutDb(): Promise<void> {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;

    CREATE TABLE IF NOT EXISTS ecot_checkout_partners (
      id BIGSERIAL PRIMARY KEY,
      public_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
      name VARCHAR(255) NOT NULL,
      display_name VARCHAR(120) NOT NULL,
      legal_name VARCHAR(255),
      tax_id VARCHAR(32),
      contact_email VARCHAR(320) NOT NULL,
      price_per_kg_brl NUMERIC(10,4) NOT NULL DEFAULT 0.25 CHECK (price_per_kg_brl > 0),
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ecot_checkout_api_keys (
      id BIGSERIAL PRIMARY KEY,
      partner_id BIGINT NOT NULL REFERENCES ecot_checkout_partners(id) ON DELETE CASCADE,
      environment VARCHAR(10) NOT NULL CHECK (environment IN ('live','test')),
      key_prefix VARCHAR(32) NOT NULL,
      key_hash CHAR(64) NOT NULL UNIQUE,
      label VARCHAR(120),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_ecot_checkout_keys_partner ON ecot_checkout_api_keys(partner_id);

    CREATE TABLE IF NOT EXISTS ecot_checkout_pools (
      id BIGSERIAL PRIMARY KEY,
      public_code UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
      environment VARCHAR(10) NOT NULL DEFAULT 'live' CHECK (environment IN ('live','test')),
      registry VARCHAR(100) NOT NULL,
      project_name VARCHAR(255) NOT NULL,
      registry_project_id VARCHAR(150) NOT NULL,
      project_url TEXT,
      vintage VARCHAR(20),
      credit_type VARCHAR(20) NOT NULL CHECK (credit_type IN ('removal','avoidance','mixed')),
      retirement_reference VARCHAR(255) NOT NULL,
      retirement_url TEXT,
      retirement_serials TEXT NOT NULL,
      retired_at TIMESTAMPTZ NOT NULL,
      beneficiary VARCHAR(255),
      total_g BIGINT NOT NULL CHECK (total_g > 0),
      allocated_g BIGINT NOT NULL DEFAULT 0 CHECK (allocated_g >= 0),
      cost_brl NUMERIC(14,2) CHECK (cost_brl IS NULL OR cost_brl >= 0),
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
      low_balance_alerted_at TIMESTAMPTZ,
      notes TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ecot_pool_no_overallocation CHECK (allocated_g <= total_g),
      CONSTRAINT ecot_pool_live_needs_evidence CHECK (
        environment = 'test' OR (retirement_url IS NOT NULL AND retirement_url LIKE 'https://%' AND length(trim(retirement_reference)) > 0)
      ),
      CONSTRAINT ecot_pool_unique_retirement UNIQUE (environment, registry, retirement_reference)
    );
    CREATE INDEX IF NOT EXISTS idx_ecot_checkout_pools_pick ON ecot_checkout_pools(environment, status, retired_at, id);

    CREATE TABLE IF NOT EXISTS ecot_checkout_compensations (
      id BIGSERIAL PRIMARY KEY,
      public_code UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
      partner_id BIGINT NOT NULL REFERENCES ecot_checkout_partners(id),
      pool_id BIGINT NOT NULL REFERENCES ecot_checkout_pools(id),
      environment VARCHAR(10) NOT NULL CHECK (environment IN ('live','test')),
      external_order_id VARCHAR(120) NOT NULL,
      amount_g BIGINT NOT NULL CHECK (amount_g > 0),
      method VARCHAR(20) NOT NULL CHECK (method IN ('declared','estimated')),
      methodology_version VARCHAR(40),
      estimate_inputs JSONB NOT NULL DEFAULT '{}'::jsonb,
      price_per_kg_brl NUMERIC(10,4) NOT NULL,
      amount_brl NUMERIC(14,4) NOT NULL CHECK (amount_brl >= 0),
      status VARCHAR(20) NOT NULL DEFAULT 'compensated' CHECK (status IN ('compensated','voided')),
      void_reason VARCHAR(255),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      voided_at TIMESTAMPTZ,
      CONSTRAINT ecot_comp_one_per_order UNIQUE (partner_id, environment, external_order_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ecot_checkout_comp_statement ON ecot_checkout_compensations(partner_id, environment, created_at);

    CREATE OR REPLACE FUNCTION ecot_checkout_guard_environment() RETURNS trigger AS $$
    DECLARE pool_env VARCHAR(10);
    BEGIN
      SELECT environment INTO pool_env FROM ecot_checkout_pools WHERE id = NEW.pool_id;
      IF pool_env IS DISTINCT FROM NEW.environment THEN
        RAISE EXCEPTION 'ECOT: compensação % não pode usar lote de ambiente %', NEW.environment, pool_env
          USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS guard_ecot_checkout_environment ON ecot_checkout_compensations;
    CREATE TRIGGER guard_ecot_checkout_environment
      BEFORE INSERT OR UPDATE OF pool_id, environment ON ecot_checkout_compensations
      FOR EACH ROW EXECUTE FUNCTION ecot_checkout_guard_environment();
  `);
}

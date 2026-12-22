import { sql, type Kysely } from 'kysely';

/**
 * 0373 — Prompt 2: persisted subscription payment orders + offline
 * release SHA-256 registry pin.
 *
 * subscription_payment_orders is the server-side record created
 * BEFORE redirecting to Paymob; the webhook grants only what this
 * row says (tenant/plan/duration/expected amount/currency), never
 * gateway-echoed order data. offline_releases.sha256 pins the exact
 * patch bytes a registry row may apply.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS subscription_payment_orders (
      id SERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      account_id INTEGER,
      gateway TEXT NOT NULL,
      merchant_order_id TEXT NOT NULL UNIQUE,
      gateway_order_id TEXT,
      plan_id INTEGER NOT NULL,
      billing_period_months INTEGER NOT NULL,
      expected_amount NUMERIC(14, 2) NOT NULL,
      currency TEXT NOT NULL DEFAULT 'EGP',
      status TEXT NOT NULL DEFAULT 'pending',
      transaction_reference TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      paid_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS subscription_payment_orders_gateway_order_idx
      ON subscription_payment_orders (gateway, gateway_order_id)
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS subscription_payment_orders_tenant_idx
      ON subscription_payment_orders (tenant_id, created_at DESC)
  `.execute(db);
  await sql`
    ALTER TABLE offline_releases ADD COLUMN IF NOT EXISTS sha256 TEXT
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE offline_releases DROP COLUMN IF EXISTS sha256`.execute(db);
  await sql`DROP TABLE IF EXISTS subscription_payment_orders`.execute(db);
}

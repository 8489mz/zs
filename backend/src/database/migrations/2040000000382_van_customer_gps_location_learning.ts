import { sql, type Kysely } from 'kysely';

/**
 * 0382 — van customer GPS location learning (owner decision
 * 2026-12-23).
 *
 * Emad's wholesale customers have no addresses or known locations,
 * and reps allegedly invent fake customers. The system now learns
 * a customer's shop location from the rep's own GPS: every van
 * visit/sale point for a customer with no confirmed location is
 * recorded as a candidate observation in
 * van_customer_location_observations; after at least 3 consistent
 * observations on at least 2 different days within 200m of their
 * median, the median point is confirmed onto the customer row
 * (customers.gps_lat/gps_lng, gps_location_source='gps_learned',
 * gps_location_confirmed_at). A manager can reset a learned
 * location, which clears the columns and the observations so
 * learning starts again. Nothing here blocks a sale: a far point
 * after confirmation only warns and raises a fraud-radar flag.
 *
 * Forward-only and idempotent: IF NOT EXISTS everywhere, no data
 * rewrite of existing rows (all new columns nullable).
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE customers ADD COLUMN IF NOT EXISTS gps_lat double precision NULL`.execute(db);
  await sql`ALTER TABLE customers ADD COLUMN IF NOT EXISTS gps_lng double precision NULL`.execute(db);
  await sql`ALTER TABLE customers ADD COLUMN IF NOT EXISTS gps_location_source varchar(32) NULL`.execute(db);
  await sql`ALTER TABLE customers ADD COLUMN IF NOT EXISTS gps_location_confirmed_at timestamptz NULL`.execute(db);
  await sql`
    CREATE TABLE IF NOT EXISTS van_customer_location_observations (
      id serial PRIMARY KEY,
      tenant_id varchar(64) NOT NULL,
      account_id integer NULL,
      customer_id integer NOT NULL,
      rep_id integer NULL,
      trip_id integer NULL,
      visit_id integer NULL,
      sale_id integer NULL,
      source varchar(16) NOT NULL DEFAULT 'visit',
      lat double precision NOT NULL,
      lng double precision NOT NULL,
      accuracy_meters double precision NULL,
      observed_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_van_cust_loc_obs_tenant_customer
      ON van_customer_location_observations (tenant_id, customer_id, observed_at)
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS van_customer_location_observations`.execute(db);
  await sql`ALTER TABLE customers DROP COLUMN IF EXISTS gps_location_confirmed_at`.execute(db);
  await sql`ALTER TABLE customers DROP COLUMN IF EXISTS gps_location_source`.execute(db);
  await sql`ALTER TABLE customers DROP COLUMN IF EXISTS gps_lng`.execute(db);
  await sql`ALTER TABLE customers DROP COLUMN IF EXISTS gps_lat`.execute(db);
}

import { sql, type Kysely } from 'kysely';

/**
 * 0397 — INV-PURCHASE-CANCEL-AMEND.
 *
 * Correcting a posted purchase invoice cancels it (mirror journal) and
 * reissues a replacement; the replacement links back to the cancelled
 * original through amended_from_purchase_id. The composite FK keeps the
 * link inside the tenant (same shape as the 0113 po_id linkage: NOT
 * VALID first, then validated — the column starts empty so validation
 * cannot fail on legacy rows), and the unique constraint makes a
 * second replacement for the same original impossible at the database
 * level, behind the row lock the amend transaction already takes.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE purchases
      ADD COLUMN IF NOT EXISTS amended_from_purchase_id BIGINT NULL
  `.execute(db);

  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_purchases_tenant_id') THEN
        ALTER TABLE purchases
          ADD CONSTRAINT uq_purchases_tenant_id UNIQUE (tenant_id, id);
      END IF;

      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_purchases_amended_from_tenant') THEN
        ALTER TABLE purchases
          ADD CONSTRAINT fk_purchases_amended_from_tenant
          FOREIGN KEY (tenant_id, amended_from_purchase_id)
          REFERENCES purchases(tenant_id, id)
          ON DELETE RESTRICT NOT VALID;
      END IF;
    END $$;
  `.execute(db);

  await sql`
    ALTER TABLE purchases
      VALIDATE CONSTRAINT fk_purchases_amended_from_tenant
  `.execute(db);

  // Unique constraint, not a plain index build: the deploy-safety gate forbids
  // non-concurrent index builds and CONCURRENTLY cannot run inside the
  // migrator transaction (0386 precedent). NULLs are distinct in a
  // Postgres unique constraint, so unamended invoices never collide,
  // and the constraint index also serves the amended-from lookup.
  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_purchases_amended_from_once') THEN
        ALTER TABLE purchases
          ADD CONSTRAINT uq_purchases_amended_from_once
          UNIQUE (tenant_id, amended_from_purchase_id);
      END IF;
    END $$;
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE purchases DROP CONSTRAINT IF EXISTS uq_purchases_amended_from_once`.execute(db);
  await sql`ALTER TABLE purchases DROP CONSTRAINT IF EXISTS fk_purchases_amended_from_tenant`.execute(db);
  await sql`ALTER TABLE purchases DROP COLUMN IF EXISTS amended_from_purchase_id`.execute(db);
}

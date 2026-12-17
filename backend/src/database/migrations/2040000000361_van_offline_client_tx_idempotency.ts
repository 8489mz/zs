import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000361: DB-stable client-transaction idempotency
 * for the four van offline writes (INV-VAN-OFFLINE-PAYLOAD-PARITY).
 *
 * Before this migration only the field collection persisted its
 * clientTxId in a column (customer_payments.client_tx_id, migration
 * 2040000000268). The van sale kept the identity only as a
 * [tx:clientTxId] tag inside the free-text sales.note plus a
 * process-local recent-result cache, so a retry after a server
 * restart (or on another process) depended on a LIKE search over
 * notes. The field return and the load requisition carried no
 * identity at all: an offline retry recorded a second return, and
 * a load retry was refused as a second pending permit.
 *
 * This migration adds the nullable client_tx_id column to sales,
 * van_field_returns and van_load_requisitions, backfills sales
 * from the legacy note tag (van rows only), and adds partial
 * unique indexes so the DATABASE serialises concurrent retries:
 * - sales (tenant_id, client_tx_id) WHERE client_tx_id IS NOT NULL
 * - van_field_returns (tenant_id, client_tx_id) WHERE NOT NULL
 * - van_load_requisitions (tenant_id, client_tx_id) WHERE NOT NULL
 * - customer_payments (tenant_id, client_tx_id) WHERE
 *   client_tx_id IS NOT NULL — unified with the other three
 *   (owner decision 2026-12-17, superseding the B8 trip scope):
 *   the client generates a real UUID per operation
 *   (crypto.randomUUID in van-sales-offline.db.ts), so one key is
 *   one collection per tenant whichever trip a retry lands on.
 *   The column itself already exists (0268) and is NOT re-added
 *   or dropped here.
 *
 * NULLS: every existing row holds NULL (except backfilled sales)
 * and keyless online writes keep storing NULL; Postgres unique
 * indexes permit multiple NULLs, so old rows are unbroken and the
 * duplicate pre-checks below exclude NULL keys.
 *
 * FAILS LOUDLY ON PURPOSE (0345/0355 pattern): if production
 * already holds two rows with the same key in any scope above,
 * the explicit pre-check raises with the duplicate count before
 * any index is created. Resolve duplicates first — never silently
 * renumber or delete money rows. A post-check asserts every index
 * exists after creation. up() is idempotent (IF NOT EXISTS
 * throughout); down() drops only what this migration added.
 */

const INDEXES: Array<{ name: string; table: string; columns: string; where: string }> = [
  {
    name: 'uq_sales_tenant_client_tx_id',
    table: 'sales',
    columns: 'tenant_id, client_tx_id',
    where: 'client_tx_id IS NOT NULL',
  },
  {
    name: 'uq_van_field_returns_tenant_client_tx_id',
    table: 'van_field_returns',
    columns: 'tenant_id, client_tx_id',
    where: 'client_tx_id IS NOT NULL',
  },
  {
    name: 'uq_van_load_requisitions_tenant_client_tx_id',
    table: 'van_load_requisitions',
    columns: 'tenant_id, client_tx_id',
    where: 'client_tx_id IS NOT NULL',
  },
  {
    name: 'uq_customer_payments_tenant_client_tx_id',
    table: 'customer_payments',
    columns: 'tenant_id, client_tx_id',
    where: 'client_tx_id IS NOT NULL',
  },
];

export async function up(db: Kysely<any>): Promise<void> {
  // An earlier unreleased draft of this migration created the
  // collection index at trip scope under this name; drop it so
  // exactly one unique index governs customer_payments.client_tx_id
  // (the 0268 twin index is non-unique and stays).
  await sql`DROP INDEX IF EXISTS uq_customer_payments_trip_client_tx_id`.execute(db);
  await sql`ALTER TABLE sales ADD COLUMN IF NOT EXISTS client_tx_id TEXT`.execute(db);
  await sql`ALTER TABLE van_field_returns ADD COLUMN IF NOT EXISTS client_tx_id TEXT`.execute(db);
  await sql`ALTER TABLE van_load_requisitions ADD COLUMN IF NOT EXISTS client_tx_id TEXT`.execute(db);

  // Backfill the sale identity from the legacy note tag so the
  // column is the single idempotency source for history too (the
  // 0268 customer_payments pattern). Van rows only: the tag is a
  // van-sale marker, never a POS one.
  await sql`
    UPDATE sales
       SET client_tx_id = substring(note FROM '\\[tx:([^\\]]+)\\]')
     WHERE client_tx_id IS NULL
       AND van_trip_id IS NOT NULL
       AND note LIKE '%[tx:%'
  `.execute(db);

  // Pre-check: fail loudly (named error, duplicate count included)
  // instead of letting CREATE UNIQUE INDEX abort with a bare 23505.
  for (const index of INDEXES) {
    const dupes = await sql<{ n: string }>`
      SELECT COUNT(*) AS n FROM (
        SELECT 1 FROM ${sql.table(index.table)}
        WHERE ${sql.raw(index.where)}
        GROUP BY ${sql.raw(index.columns)}
        HAVING COUNT(*) > 1
      ) AS d
    `.execute(db);
    const count = Number(dupes.rows[0]?.n ?? 0);
    if (count > 0) {
      throw new Error(
        `van offline client-tx idempotency backstop refused: ${index.table} already holds ${count} duplicate (${index.columns}) group(s); resolve duplicates first, never silently renumber rows`,
      );
    }
  }

  for (const index of INDEXES) {
    await sql`
      CREATE UNIQUE INDEX IF NOT EXISTS ${sql.ref(index.name)}
      ON ${sql.table(index.table)} (${sql.raw(index.columns)})
      WHERE ${sql.raw(index.where)}
    `.execute(db);
  }

  // Post-check: every index must exist after creation.
  for (const index of INDEXES) {
    const found = await sql<{ n: string }>`
      SELECT COUNT(*) AS n FROM pg_indexes
      WHERE indexname = ${index.name}
    `.execute(db);
    if (Number(found.rows[0]?.n ?? 0) !== 1) {
      throw new Error(
        `van offline client-tx idempotency backstop incomplete: the unique index ${index.name} does not exist after creation`,
      );
    }
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const index of INDEXES) {
    await sql`DROP INDEX IF EXISTS ${sql.ref(index.name)}`.execute(db);
  }
  await sql`ALTER TABLE van_load_requisitions DROP COLUMN IF EXISTS client_tx_id`.execute(db);
  await sql`ALTER TABLE van_field_returns DROP COLUMN IF EXISTS client_tx_id`.execute(db);
  await sql`ALTER TABLE sales DROP COLUMN IF EXISTS client_tx_id`.execute(db);
  // customer_payments.client_tx_id predates this migration (0268)
  // and stays.
}

export const migration = { up, down };

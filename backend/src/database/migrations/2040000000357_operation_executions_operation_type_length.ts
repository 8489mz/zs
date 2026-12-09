import { sql, type Kysely } from 'kysely';

/**
 * Widens `operation_executions.operation_type` (VARCHAR(50) -> VARCHAR(200))
 * and `idempotency_key` (VARCHAR(100) -> VARCHAR(160)).
 *
 * Tier-1 financial routes covered by IdempotencyInterceptor include paths whose
 * `${method}:${routePath}` exceeds 50 characters (e.g.
 * `POST:/api/v1/cashier-shifts/:id/cash-movements/:movementId/reverse` = 68 chars,
 * `POST:/api/v1/goods-receipts/purchases/:purchaseId/verify-three-way-match` = 72 chars,
 * `POST:/api/storefront/admin/orders/:id/convert-to-sale` = 53 chars).
 * In PostgreSQL, widening VARCHAR lengths is an instant metadata-only DDL with
 * no table or index rewrite, and is safe/idempotent on re-run.
 */
async function tableExists(db: Kysely<unknown>, table: string): Promise<boolean> {
  const result = await sql<{ reg: string | null }>`SELECT to_regclass(${table})::text AS reg`.execute(db);
  return Boolean(result.rows[0]?.reg);
}

export async function up(db: Kysely<unknown>): Promise<void> {
  if (!(await tableExists(db, 'operation_executions'))) return;
  await sql`ALTER TABLE operation_executions ALTER COLUMN operation_type TYPE VARCHAR(200)`.execute(db);
  await sql`ALTER TABLE operation_executions ALTER COLUMN idempotency_key TYPE VARCHAR(160)`.execute(db);
}

export async function down(_db: Kysely<unknown>): Promise<void> {
  // Intentional no-op: shrinking VARCHAR columns risks truncating/failing on stored long route keys.
}

export const migration = { up, down };

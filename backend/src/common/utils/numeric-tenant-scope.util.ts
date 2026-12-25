const INT4_MAX = 2147483647;

/**
 * The van visit/trail/survey/location tables (migrations 0222, 0382)
 * carry an INTEGER account_id, while a tenant's real account id is
 * text (`<tenantId>:main`). Writing the text id there is refused by
 * Postgres with 22P02 and, inside a sale transaction, rolls the
 * whole invoice back (INV-VAN-NUMERIC-ACCOUNT-SCOPE).
 *
 * Every writer of those columns goes through this helper: a numeric
 * account id is kept, anything else is stored as 0 — the same value
 * tenant transfer writes for NUMERIC_TENANT_SCOPE_ACCOUNT_ID_TABLES.
 * Rows stay scoped by tenant_id; no read filters on this column.
 */
export function toNumericTenantScope(accountId: string | number | null | undefined): number {
  const parsed = Number(accountId);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= INT4_MAX ? parsed : 0;
}

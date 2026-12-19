import { sql, type Kysely, type Transaction } from '../../database/kysely';
import type { Database } from '../../database/database.types';

/**
 * Canonical row-lock order (Core Pack 4 Axis 2, INV-CANONICAL-LOCK-ORDER).
 *
 * Every multi-row / multi-table writer takes row locks in ONE global
 * hierarchy, ids ascending inside each table, so two concurrent flows
 * can never hold-and-wait in opposite orders (SQLSTATE 40P01):
 *
 *   1. document header row (purchase / bill / schedule / shift source)
 *   2. suppliers            (asc)  — before products & supplier_payments
 *   3. products             (asc)  — then product_location_stock (asc)
 *   4. supplier_payments    (asc)
 *   5. cashier_shifts       (asc)
 *   6. accounting_accounts  (asc)  — single SELECT ... FOR UPDATE,
 *      taken last by the journal writer, so a balance read under the
 *      account lock can never race a journal insert.
 *
 * A flow that needs a later table first (e.g. it must read a
 * supplier_payment to learn its supplier) reads it WITHOUT a lock,
 * locks the earlier table, then re-reads the later row FOR UPDATE and
 * re-validates the fields it acted on.
 */
export function canonicalLockIds(ids: readonly number[]): number[] {
  return [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0).sort((a, b) => a - b);
}

type LockExecutor = Kysely<Database> | Transaction<Database>;

/** Lock supplier rows ascending. Returns the locked rows (id, balance). */
export async function lockSuppliersAsc(
  trx: LockExecutor,
  tenantId: string,
  supplierIds: readonly number[],
): Promise<Array<{ id: number; balance: number | string | null }>> {
  const ids = canonicalLockIds(supplierIds);
  if (!ids.length) return [];
  const rows = await trx
    .selectFrom('suppliers')
    .select(['id', 'balance'])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', ids)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  return rows as Array<{ id: number; balance: number | string | null }>;
}

/** Lock supplier_payment rows ascending (after their supplier). */
export async function lockSupplierPaymentsAsc(
  trx: LockExecutor,
  tenantId: string,
  paymentIds: readonly number[],
): Promise<Array<Record<string, unknown>>> {
  const ids = canonicalLockIds(paymentIds);
  if (!ids.length) return [];
  const rows = await trx
    .selectFrom('supplier_payments')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', ids)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  return rows as Array<Record<string, unknown>>;
}

/** Lock cashier shift rows ascending (drawer-to-drawer transfers). */
export async function lockCashierShiftsAsc(
  trx: LockExecutor,
  tenantId: string,
  shiftIds: readonly number[],
): Promise<Array<Record<string, unknown>>> {
  const ids = canonicalLockIds(shiftIds);
  if (!ids.length) return [];
  const rows = await trx
    .selectFrom('cashier_shifts')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', ids)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  return rows as Array<Record<string, unknown>>;
}

export interface LockedAccountingAccount {
  id: number;
  code: string;
  is_tax: boolean;
  account_group: string;
  is_cash_bank: boolean;
  overdraft_limit: number;
}

/**
 * Lock chart accounts ascending in ONE query — the journal writer's
 * serialization point. is_cash_bank / overdraft_limit are read through
 * to_jsonb so minimal test schemas that predate those columns still
 * post (absent flag = not cash/bank, absent limit = 0); production
 * schemas carry both columns (migration 0368).
 */
export async function lockAccountingAccountsAsc(
  trx: LockExecutor,
  tenantId: string,
  accountIds: readonly number[],
  options?: { includeInactive?: boolean },
): Promise<LockedAccountingAccount[]> {
  const ids = canonicalLockIds(accountIds);
  if (!ids.length) return [];
  let query = trx
    .selectFrom('accounting_accounts')
    .select([
      'id',
      'code',
      'is_tax',
      'account_group',
      sql<boolean>`COALESCE((to_jsonb(accounting_accounts)->>'is_cash_bank')::boolean, FALSE)`.as('is_cash_bank'),
      sql<number>`COALESCE((to_jsonb(accounting_accounts)->>'overdraft_limit')::numeric, 0)`.as('overdraft_limit'),
    ])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', ids);
  if (!options?.includeInactive) query = query.where('is_active', '=', true);
  const rows = await query.orderBy('id', 'asc').forUpdate().execute();
  return rows.map((row: any) => ({
    id: Number(row.id),
    code: String(row.code || ''),
    is_tax: Boolean(row.is_tax),
    account_group: String(row.account_group || ''),
    is_cash_bank: Boolean(row.is_cash_bank),
    overdraft_limit: Number(row.overdraft_limit || 0),
  }));
}

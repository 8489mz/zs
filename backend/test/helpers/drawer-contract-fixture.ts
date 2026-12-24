/*
 * Fixture for the drawer-cash contract specs: the FULL migrated schema
 * on PGlite (real columns, constraints and immutability triggers) with
 * one tenant, one branch/location, an admin, a cashier, a supplier and
 * a product. Services are the real ones.
 */
import * as path from 'node:path';
import * as bcrypt from 'bcryptjs';
import { Kysely, Migrator, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { FileMigrationProvider } from '../../src/database/migration-provider';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { CashDrawerService } from '../../src/modules/cash-drawer/cash-drawer.service';
import { PurchasesFinanceService } from '../../src/modules/purchases/services/purchases-finance.service';
import { PurchasesWriteService } from '../../src/modules/purchases/services/purchases-write.service';
import { runExtendedAccountingIntegrityChecks } from '../../src/modules/accounting/accounting-integrity-extended';
import { freshPGlite } from './pglite-clone';

export const TENANT = 't-drawer';
export const ACCOUNT = 'a-drawer';
export const PASSWORD = 'Passw0rd!';

export function authFor(userId: number, role: 'admin' | 'cashier'): AuthContext {
  return {
    userId,
    sessionId: `spec-${userId}`,
    username: `${role}-${userId}`,
    role,
    permissions: ['purchases', 'sales', 'canEditPrice', 'canDiscount'],
    tenantId: TENANT,
    accountId: ACCOUNT,
  } as unknown as AuthContext;
}

export async function buildDrawerFixture() {
  const [{ pg_trgm }, { btree_gist }, { pgcrypto }, { uuid_ossp }] = await Promise.all([
    import('@electric-sql/pglite/contrib/pg_trgm' as string),
    import('@electric-sql/pglite/contrib/btree_gist' as string),
    import('@electric-sql/pglite/contrib/pgcrypto' as string),
    import('@electric-sql/pglite/contrib/uuid_ossp' as string),
  ]);
  const pg = await freshPGlite({ extensions: { pg_trgm, btree_gist, pgcrypto, uuid_ossp } });
  const origQuery = pg.query.bind(pg);
  (pg as any).query = async (query: string, params?: any[], options?: any) => {
    if (!params || params.length === 0) {
      const results = await pg.exec(query, options);
      return results[results.length - 1] ?? { rows: [], fields: [], affectedRows: 0 };
    }
    return origQuery(query, params, options);
  };
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  const migrationsFolder = path.resolve(__dirname, '../../src/database/migrations');
  const { error } = await new Migrator({
    db,
    provider: new FileMigrationProvider(migrationsFolder),
  }).migrateToLatest();
  if (error) throw error;

  const scope = { tenant_id: TENANT, account_id: ACCOUNT };
  const insert = async (table: string, values: Record<string, unknown>): Promise<number> => {
    const row = await db.insertInto(table).values(values).returning('id').executeTakeFirstOrThrow();
    return Number((row as { id: number }).id);
  };
  await sql`insert into tenants (id, slug, business_name, owner_name, owner_phone, status, trial_starts_at, trial_ends_at)
    values (${TENANT}, ${TENANT}, 'Drawer', 'Owner', '0100000000', 'active', now(), now() + interval '1 year')`.execute(
    db,
  );
  const foundation = new AccountingTenantFoundationService();
  await foundation.ensureForScope(db, { tenantId: TENANT, accountId: ACCOUNT });

  // The treasury overdraft guard needs funded cash accounts.
  const accountIdOf = async (code: string) =>
    Number(
      (
        await db
          .selectFrom('accounting_accounts')
          .select('id')
          .where('tenant_id', '=', TENANT)
          .where('code', '=', code)
          .executeTakeFirstOrThrow()
      ).id,
    );
  const opening = await insert('journal_entries', {
    ...scope,
    entry_no: 'OPEN-1',
    entry_date: new Date(),
    description: 'opening cash',
    source_type: 'opening_balance',
    source_id: 1,
    status: 'draft',
  });
  const equity = await accountIdOf('3100');
  for (const code of ['1110', '1111']) {
    for (const [account, debit, credit] of [
      [await accountIdOf(code), 100000, 0],
      [equity, 0, 100000],
    ]) {
      await db
        .insertInto('journal_entry_lines')
        .values({ tenant_id: TENANT, journal_entry_id: opening, account_id: account, debit, credit, description: '' })
        .execute();
    }
  }
  await db.updateTable('journal_entries').set({ status: 'posted' }).where('id', '=', opening).execute();

  const branchId = await insert('branches', { ...scope, name: 'Main' });
  const locationId = await insert('stock_locations', { ...scope, name: 'Store', branch_id: branchId });
  const passwordHash = await bcrypt.hash(PASSWORD, 4);
  const user = (role: string, username: string) =>
    insert('users', {
      ...scope,
      username,
      role,
      password_hash: passwordHash,
      password_salt: '',
      is_active: true,
    });
  const adminId = await user('admin', 'drawer-admin');
  const cashierId = await user('cashier', 'drawer-cashier');
  const supplierId = await insert('suppliers', { ...scope, name: 'Supplier', balance: 0 });
  const productId = await insert('products', { ...scope, name: 'Widget', cost_price: 10, retail_price: 20 });

  const tx = new TransactionHelper();
  const posting = new AccountingPostingService(foundation);
  const audit = { log: async () => undefined, logWithExecutor: async () => undefined } as any;
  const drawer = new CashDrawerService(db as any, tx, posting);
  const purchases = new PurchasesWriteService(
    db as any,
    tx,
    audit,
    new PurchasesFinanceService(),
    {
      getPurchaseById: async (id: number) => ({ purchase: { id } }),
      listPurchases: async () => ({ purchases: [] }),
    } as never,
    posting,
    {} as never,
    drawer,
  );

  const openShift = async (openedBy: number, openingCash: number, createdAt: Date): Promise<number> =>
    insert('cashier_shifts', {
      ...scope,
      doc_no: `SH-${openedBy}-${createdAt.getTime()}`,
      opened_by: openedBy,
      status: 'open',
      opening_cash: openingCash,
      opening_note: '',
      expected_cash: openingCash,
      branch_id: branchId,
      location_id: locationId,
      created_at: createdAt,
    });

  const cashSale = async (createdBy: number, amount: number, createdAt: Date): Promise<number> => {
    const saleId = await insert('sales', {
      ...scope,
      doc_no: `S-${createdBy}-${createdAt.getTime()}`,
      customer_name: '',
      payment_type: 'cash',
      payment_channel: 'cash',
      subtotal: amount,
      total: amount,
      paid_amount: amount,
      status: 'posted',
      branch_id: branchId,
      location_id: locationId,
      created_by: createdBy,
      created_at: createdAt,
    });
    await insert('sale_payments', { ...scope, sale_id: saleId, payment_channel: 'cash', amount });
    return saleId;
  };

  /** Shift ids the integrity report would flag as drifting. */
  const driftingShifts = async (): Promise<number[]> => {
    const ids: number[] = [];
    await runExtendedAccountingIntegrityChecks(db as any, TENANT, 0.001, async (code, query) => {
      if (code !== 'CASHIER_SHIFTS_RECONCILIATION') return;
      const rows = await sql<{ shift_id: string; expected_drift: string }>`${query}`.execute(db);
      for (const row of rows.rows) if (Math.abs(Number(row.expected_drift)) > 0.001) ids.push(Number(row.shift_id));
    });
    return ids;
  };

  return {
    cashSale,
    driftingShifts,
    db,
    scope,
    insert,
    drawer,
    purchases,
    adminId,
    cashierId,
    supplierId,
    productId,
    branchId,
    locationId,
    openShift,
  };
}

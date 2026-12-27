/**
 * One tenant on the real migrated schema with the real inventory,
 * purchase, sale and return services, for behaviour specs that run a
 * mixed sequence over one product.
 */
import { strict as assert } from 'node:assert';
import { Kysely, sql } from 'kysely';
import { bootMigratedDb } from './migrated-van-tenant';
import type { Database } from '../../src/database/database.types';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuditService } from '../../src/core/audit/audit.service';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesWriteService } from '../../src/modules/sales/services/sales-write.service';
import { RestaurantFoodWasteService } from '../../src/modules/sales/services/restaurant-food-waste.service';
import { PurchasesFinanceService } from '../../src/modules/purchases/services/purchases-finance.service';
import { PurchasesWriteService } from '../../src/modules/purchases/services/purchases-write.service';
import { ReturnsService } from '../../src/modules/returns/returns.service';
import { InventoryScopeService } from '../../src/modules/inventory/services/inventory-scope.service';
import { InventoryTransferService } from '../../src/modules/inventory/services/inventory-transfer.service';
import { InventoryCountService } from '../../src/modules/inventory/services/inventory-count.service';
import { InventoryAdjustmentService } from '../../src/modules/inventory/services/inventory-adjustment.service';
import { ManufacturingService } from '../../src/modules/manufacturing/services/manufacturing.service';

export const CARTON = 12;

export async function insertRow(db: Kysely<Database>, table: string, values: Record<string, unknown>): Promise<number> {
  const row = await (db as any).insertInto(table).values(values).returning(['id']).executeTakeFirstOrThrow();
  return Number(row.id);
}

export async function bootInventoryFlow(currency: string, tenantId = `flow-${currency.toLowerCase()}`) {
  const db = await bootMigratedDb();
  const accountId = `${tenantId}:main`;
  const scope = { tenant_id: tenantId, account_id: accountId };
  const branchId = await insertRow(db, 'branches', { ...scope, name: 'main', is_active: true });
  const location = (name: string) =>
    insertRow(db, 'stock_locations', {
      ...scope,
      branch_id: branchId,
      name,
      location_type: 'branch_stock',
      is_active: true,
    });
  const storeId = await location('store');
  const backId = await location('back');
  const userId = await insertRow(db, 'users', {
    tenant_id: tenantId,
    username: `${tenantId}-admin`,
    role: 'admin',
    is_active: true,
    password_hash: 'x',
    password_salt: 'x',
    default_branch_id: branchId,
  });
  const supplierId = await insertRow(db, 'suppliers', { ...scope, name: 'supplier' });
  for (const [key, value] of [
    ['currency', currency],
    ['timezone', 'Africa/Cairo'],
    ['allowNegativeStockSales', 'false'],
  ]) {
    await sql`
      INSERT INTO settings (tenant_id, account_id, key, value)
      VALUES (${tenantId}, ${accountId}, ${key}, ${JSON.stringify(value)})
      ON CONFLICT (tenant_id, key) DO UPDATE SET value = excluded.value
    `.execute(db);
  }
  const foundation = new AccountingTenantFoundationService();
  await foundation.ensureForScope(db, { tenantId, accountId });

  const createProduct = async (name: string): Promise<number> => {
    const id = await insertRow(db, 'products', {
      ...scope,
      name,
      retail_price: 30,
      wholesale_price: 0,
      cost_price: 0,
      stock_qty: 0,
      is_active: true,
    });
    for (const [unit, multiplier, isBase] of [
      ['قطعة', 1, true],
      ['كرتونة', CARTON, false],
    ] as const) {
      await insertRow(db, 'product_units', {
        ...scope,
        product_id: id,
        name: unit,
        multiplier,
        is_base_unit: isBase,
      });
    }
    return id;
  };

  const auth = {
    userId,
    sessionId: 'spec',
    username: 'admin',
    role: 'admin',
    permissions: ['sales', 'purchases', 'returns', 'inventory', 'canEditPrice', 'canAdjustInventory'],
    tenantId,
    accountId,
  } as unknown as AuthContext;

  const tx = new TransactionHelper();
  const audit = new AuditService(db);
  const idempotency = new IdempotencyService(db);
  const posting = new AccountingPostingService(foundation);
  const authz = new SalesAuthorizationService(db);
  const salesQuery = new SalesQueryService(db, authz);
  const planFeatures = { hasFeatureForAuth: async () => false, assertFeatureForAuth: async () => undefined };
  const sales = new SalesWriteService(
    db,
    tx,
    audit,
    authz,
    new SalesFinanceService(db),
    salesQuery,
    posting,
    idempotency,
    planFeatures as never,
    {} as never,
  );
  const purchaseQueryStub = { listPurchases: async () => ({}), getPurchaseById: async () => ({}) };
  const purchases = new PurchasesWriteService(
    db,
    tx,
    audit,
    new PurchasesFinanceService(),
    purchaseQueryStub as never,
    posting,
    idempotency,
  );
  const returns = new ReturnsService(db, tx, audit, posting, idempotency);
  const scopeService = new InventoryScopeService(db);
  const transfers = new InventoryTransferService(db, tx, audit, scopeService, idempotency, posting);
  const counts = new InventoryCountService(db, tx, audit, scopeService, idempotency, posting);
  // The adjustment response embeds a movement list read on the pool handle; PGlite has one connection, so it is stubbed.
  const responseOnlyCounts = { listStockMovements: async () => ({ stockMovements: [] }) } as never;
  const adjustments = new InventoryAdjustmentService(
    db,
    tx,
    audit,
    responseOnlyCounts,
    scopeService,
    idempotency,
    posting,
  );
  const foodWaste = new RestaurantFoodWasteService(db, posting, audit);
  const manufacturing = new ManufacturingService(db, tx, audit, posting);

  const inventoryAccount = Number(
    (
      await sql<{ id: number }>`SELECT inventory_account_id AS id FROM accounting_settings
      WHERE tenant_id = ${tenantId}`.execute(db)
    ).rows[0].id,
  );
  const scalar = async (query: ReturnType<typeof sql<{ v: string | number | null }>>): Promise<number> =>
    Number((await query.execute(db)).rows[0]?.v ?? 0);

  /** Quantity, WAC and GL inventory for one product (the only one with entries). */
  const measure = async (productId: number) => ({
    globalQty: await scalar(
      sql`SELECT stock_qty AS v FROM products WHERE tenant_id = ${tenantId} AND id = ${productId}`,
    ),
    wac: await scalar(sql`SELECT cost_price AS v FROM products WHERE tenant_id = ${tenantId} AND id = ${productId}`),
    locationSum: await scalar(sql`SELECT COALESCE(SUM(qty), 0) AS v FROM product_location_stock
      WHERE tenant_id = ${tenantId} AND product_id = ${productId}`),
    movementSum: await scalar(sql`SELECT COALESCE(SUM(qty), 0) AS v FROM stock_movements
      WHERE tenant_id = ${tenantId} AND product_id = ${productId}`),
    inventoryBalance: await scalar(sql`SELECT COALESCE(SUM(l.debit - l.credit), 0) AS v
      FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
      WHERE l.tenant_id = ${tenantId} AND l.account_id = ${inventoryAccount} AND j.status IN ('posted', 'reversed')`),
  });

  const assertJournalsBalance = async (step: string): Promise<void> => {
    const unbalanced = await sql<{ id: number }>`
      SELECT j.id FROM journal_entries j JOIN journal_entry_lines l ON l.journal_entry_id = j.id AND l.tenant_id = j.tenant_id
      WHERE j.tenant_id = ${tenantId} GROUP BY j.id HAVING ABS(SUM(l.debit) - SUM(l.credit)) > 0.0000001
    `.execute(db);
    assert.deepEqual(unbalanced.rows, [], `${step}: every journal balances`);
  };

  const latestId = (table: 'sales' | 'purchases' | 'stock_transfers'): Promise<number> =>
    scalar(sql`SELECT MAX(id) AS v FROM ${sql.table(table)} WHERE tenant_id = ${tenantId}`);

  return {
    db,
    tenantId,
    accountId,
    branchId,
    storeId,
    backId,
    supplierId,
    auth,
    sales,
    purchases,
    returns,
    transfers,
    counts,
    adjustments,
    foodWaste,
    manufacturing,
    createProduct,
    measure,
    assertJournalsBalance,
    latestId,
  };
}

export type InventoryFlow = Awaited<ReturnType<typeof bootInventoryFlow>>;

export function purchasePayload(flow: InventoryFlow, productId: number, qty: number, cost: number, cartons = false) {
  return {
    supplierId: flow.supplierId,
    paymentType: 'credit',
    branchId: flow.branchId,
    locationId: flow.storeId,
    items: [{ productId, qty, cost, unitName: cartons ? 'كرتونة' : 'قطعة', unitMultiplier: cartons ? CARTON : 1 }],
  } as never;
}

export function salePayload(flow: InventoryFlow, productId: number, qty: number, cartons = false) {
  const price = cartons ? 30 * CARTON : 30;
  return {
    items: [{ productId, qty, price, unitName: cartons ? 'كرتونة' : 'قطعة', unitMultiplier: cartons ? CARTON : 1 }],
    discount: 0,
    taxRate: 0,
    paymentType: 'cash',
    paymentChannel: 'card',
    payments: [{ paymentChannel: 'card', amount: qty * price }],
    branchId: flow.branchId,
    locationId: flow.storeId,
  } as never;
}

/*
 * One price rule for selling, editing and holding, through the real
 * services on the migrated schema:
 * - category rules apply at sale, and a walk-in takes the default list;
 * - on retail the list price and a public offer never stack: the lower wins;
 * - edit prices and judges a list line as sale does;
 * - a held draft knows units and tiers, and still asks for a real reduction;
 * - the cashier discount cap is measured on the net after line discounts;
 * - an offline receipt at the catalogue price still syncs under a list.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely, sql } from 'kysely';
import type { Database } from '../../src/database/database.types';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { idempotencyStorage } from '../../src/core/idempotency/idempotency.context';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuditService } from '../../src/core/audit/audit.service';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { hashPosOfflineDeviceToken } from '../../src/modules/sales/services/pos-offline-device.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesWriteService } from '../../src/modules/sales/services/sales-write.service';
import { bootMigratedDb, seedVanTenant, type VanTenant } from '../helpers/migrated-van-tenant';

const PIN = '1234';

let db: Kysely<Database>;
let any: any;
let tenant: VanTenant;
let service: SalesWriteService;
let offlineSeq = 0;

function actor(userId: number, role: string, permissions: string[]): AuthContext {
  const { tenantId, accountId } = tenant;
  return { userId, sessionId: 's', username: `u${userId}`, role, permissions, tenantId, accountId } as AuthContext;
}

async function insert(table: string, values: Record<string, unknown>): Promise<number> {
  const row = await any
    .insertInto(table)
    .values({ tenant_id: tenant.tenantId, account_id: tenant.accountId, ...values })
    .returning('id')
    .executeTakeFirstOrThrow();
  return Number(row.id);
}

async function setSetting(key: string, value: unknown): Promise<void> {
  await sql`
    INSERT INTO settings (tenant_id, account_id, key, value)
    VALUES (${tenant.tenantId}, ${tenant.accountId}, ${key}, ${JSON.stringify(value)})
    ON CONFLICT (tenant_id, key) DO UPDATE SET value = excluded.value
  `.execute(db);
  SalesWriteService.invalidateSettingsCache(tenant.tenantId);
}

async function insertUser(username: string, role: string): Promise<number> {
  const id = await insert('users', {
    username,
    password_hash: 'x',
    password_salt: 'x',
    role,
    is_active: true,
  });
  await insert('cashier_shifts', { opened_by: id, branch_id: tenant.branchId, status: 'open' });
  return id;
}

async function product(name: string, extra: Record<string, unknown> = {}): Promise<number> {
  const id = await insert('products', {
    name,
    retail_price: 100,
    wholesale_price: 80,
    cost_price: 10,
    stock_qty: 500,
    is_active: true,
    ...extra,
  });
  await insert('product_location_stock', {
    product_id: id,
    location_id: tenant.warehouseId,
    branch_id: tenant.branchId,
    qty: 500,
  });
  return id;
}

const line = (productId: number, price: number, extra: Record<string, unknown> = {}) => ({
  productId,
  qty: 1,
  price,
  priceType: 'retail',
  unitMultiplier: 1,
  ...extra,
});

function payload(items: any[], total: number, extra: Record<string, unknown> = {}): any {
  return {
    items,
    discount: 0,
    taxRate: 0,
    paymentType: 'cash',
    paymentChannel: 'card',
    payments: [{ paymentChannel: 'card', amount: total }],
    expectedTotal: total,
    branchId: tenant.branchId,
    locationId: tenant.warehouseId,
    source: 'pos',
    ...extra,
  };
}

async function createSale(auth: AuthContext, body: any): Promise<number> {
  const created = (await service.createSale(body, auth)) as any;
  return Number(created?.sale?.id ?? created?.saleId ?? created?.id);
}

async function storedPrices(saleId: number): Promise<number[]> {
  const rows = await any.selectFrom('sale_items').select('unit_price').where('sale_id', '=', saleId).execute();
  return rows.map((row: any) => Number(row.unit_price));
}

const rejectsCode = (run: () => Promise<unknown>, code: string) =>
  assert.rejects(run, (error: any) => (error?.code === code ? true : (console.error(error), false)), code);

async function main(): Promise<void> {
  db = await bootMigratedDb();
  any = db;
  tenant = await seedVanTenant(db, 't-line-price');
  await any
    .updateTable('branches')
    .set({ default_stock_location_id: tenant.warehouseId })
    .where('id', '=', tenant.branchId)
    .execute();
  const admin = actor(await insertUser('boss', 'admin'), 'admin', ['sales']);
  const cashier = actor(await insertUser('till', 'cashier'), 'cashier', ['sales', 'canDiscount']);
  await setSetting('managerPin', PIN);

  const authz = new SalesAuthorizationService(db);
  const planFeatures = {
    hasFeature: () => true,
    hasFeatureForAuth: (_auth: unknown, feature: string) => feature !== 'restaurant',
  };
  service = new SalesWriteService(
    db,
    new TransactionHelper(),
    new AuditService(db),
    authz,
    new SalesFinanceService(db),
    new SalesQueryService(db, authz),
    new AccountingPostingService(new AccountingTenantFoundationService()),
    new IdempotencyService(db),
    planFeatures as never,
    {} as never,
    undefined,
    undefined,
    // No shift is closed here, so the drawer is only needed to exist.
    {} as never,
  );

  const categoryId = await insert('product_categories', { name: 'drinks' });
  const byCategory = await product('by category', { category_id: categoryId });
  const listed = await product('listed');
  const offerBetter = await product('offer better');
  const listBetter = await product('list better');
  const deep = await product('deep list', { min_selling_price: 60 });
  const plain = await product('plain', { half_wholesale_price: 90, credit_price: 120 });
  await insert('product_units', { product_id: plain, name: 'كرتونة', multiplier: 12, is_base_unit: false });
  for (const [productId, value] of [
    [offerBetter, 8],
    [listBetter, 5],
  ]) {
    await insert('product_offers', { product_id: productId, offer_type: 'percent', value, is_active: true });
  }

  const list = async (name: string, isDefault: boolean, items: Array<Record<string, unknown>>) => {
    const id = await insert('price_lists', {
      code: name,
      name,
      type: 'percentage',
      default_discount_percent: 0,
      is_default: isDefault,
      is_active: true,
    });
    for (const item of items) await insert('price_list_items', { price_list_id: id, min_quantity: 1, ...item });
    return id;
  };
  await list('default', true, [
    { category_id: categoryId, discount_percent: 5 },
    { product_id: listed, fixed_price: 95 },
    { product_id: offerBetter, discount_percent: 5 },
    { product_id: listBetter, discount_percent: 8 },
    { product_id: deep, fixed_price: 50 },
  ]);
  const ownList = await list('assigned', false, [
    { product_id: listed, fixed_price: 90 },
    { product_id: deep, fixed_price: 50 },
  ]);
  const customer = (name: string, type: string, priceListId: number | null = null) =>
    insert('customers', {
      name,
      customer_type: type,
      price_list_id: priceListId,
      is_active: true,
      credit_limit: 10000,
    });
  const listCustomer = await customer('list', 'cash', ownList);
  const halfCustomer = await customer('half', 'half_wholesale');
  const creditCustomer = await customer('credit', 'credit');

  // A category rule prices the line at sale time.
  const category = await createSale(cashier, payload([line(byCategory, 95)], 95));
  assert.deepEqual(await storedPrices(category), [95]);

  // A walk-in takes the default list; an untouched catalogue price adopts it.
  assert.deepEqual(await storedPrices(await createSale(cashier, payload([line(listed, 95)], 95))), [95]);
  const adopted = payload([line(listed, 100)], 95, { expectedTotal: undefined });
  assert.deepEqual(await storedPrices(await createSale(cashier, adopted)), [95]);

  // List and offer never stack: the lower one is the allowed price.
  assert.deepEqual(await storedPrices(await createSale(cashier, payload([line(offerBetter, 92)], 92))), [92]);
  await rejectsCode(() => createSale(cashier, payload([line(offerBetter, 95)], 95)), 'MANAGER_AUTH_REQUIRED');
  assert.deepEqual(await storedPrices(await createSale(cashier, payload([line(listBetter, 92)], 92))), [92]);

  // Edit prices from the customer's list: its price is not a manual reduction.
  const sold = await createSale(cashier, payload([line(listed, 90)], 90, { customerId: listCustomer }));
  const edit = (items: any[], total: number, extra: Record<string, unknown> = {}) =>
    payload(items, total, { customerId: listCustomer, editReason: 'correction', ...extra });
  await service.updateSale(sold, edit([line(listed, 90, { qty: 2 })], 180, { managerPin: PIN }), cashier);
  assert.deepEqual(await storedPrices(sold), [90]);
  const manualEdits = await any.selectFrom('pos_audit_events').select('id').where('sale_id', '=', sold).execute();
  assert.equal(manualEdits.length, 0);
  // A list line below the selling floor does not lower the floor on edit.
  const floored = await createSale(admin, payload([line(deep, 50)], 50, { customerId: listCustomer }));
  await service.updateSale(floored, edit([line(deep, 50)], 50, { managerPin: PIN }), admin);
  const note = await any.selectFrom('sales').select('note').where('id', '=', floored).executeTakeFirstOrThrow();
  assert.match(String(note.note), /تحت الحد/);

  // Holding uses the sale price check: carton, half-wholesale and credit pass.
  const hold = (item: any, extra: Record<string, unknown> = {}) =>
    service.saveHeldSale({ items: [{ name: 'x', ...item }], ...extra } as any, cashier);
  await hold(line(plain, 1200, { unitName: 'كرتونة', unitMultiplier: 12 }));
  await hold(line(plain, 90, { priceType: 'half_wholesale' }), { customerId: halfCustomer });
  await hold(line(plain, 120, { priceType: 'credit' }), { customerId: creditCustomer });
  await rejectsCode(() => hold(line(plain, 80)), 'MANAGER_AUTH_REQUIRED');
  await hold(line(plain, 80), { managerPin: PIN });

  // Cap on the net: 5 off the line + 5 off the invoice is 10% of gross, 10.5% of net.
  const discounted = [line(plain, 100, { lineDiscount: 5 })];
  await rejectsCode(() => createSale(cashier, payload(discounted, 90, { discount: 5 })), 'MANAGER_AUTH_REQUIRED');
  await createSale(cashier, payload(discounted, 90, { discount: 5, managerPin: PIN }));
  await rejectsCode(() => hold(discounted[0], { discount: 5 }), 'MANAGER_AUTH_REQUIRED');

  // Offline receipts at the catalogue price sync although a list is cheaper.
  await insert('pos_offline_devices', {
    user_id: cashier.userId,
    terminal_code: 'T1',
    token_hash: hashPosOfflineDeviceToken('device-token'),
  });
  for (const productId of [listed, deep]) {
    offlineSeq += 1;
    const body = payload([line(productId, 100)], 100, {
      offlineDocNo: `INV-T1-261226-000${offlineSeq}`,
      offlineCreatedAt: new Date().toISOString(),
      terminalCode: 'T1',
      offlineDeviceToken: 'device-token',
    });
    const offline = await idempotencyStorage.run({ idempotencyKey: `offline-${offlineSeq}` }, () =>
      createSale(cashier, body),
    );
    assert.deepEqual(await storedPrices(offline), [100]);
  }

  console.log('sale-line-price-rules.spec: ok');
  await db.destroy();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

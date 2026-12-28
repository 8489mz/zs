/*
 * Sale tax rules, through the real createSale / updateSale on the migrated
 * schema:
 * - exempting a taxed tenant's invoice needs sale authority or a manager PIN
 *   the authorizer accepts, on create and on edit;
 * - "prices include tax" is the tenant's taxMode on create and the stored
 *   invoice's own value on edit, never the request's;
 * - totals are rounded once at book digits, so the screen total is accepted.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely, sql } from 'kysely';
import type { Database } from '../../src/database/database.types';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuditService } from '../../src/core/audit/audit.service';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesWriteService } from '../../src/modules/sales/services/sales-write.service';
import { bootMigratedDb, seedVanTenant, type VanTenant } from '../helpers/migrated-van-tenant';

const PIN = '1234';
const WRONG_PIN = '9999';

let db: Kysely<Database>;
let tenant: VanTenant;
let service: SalesWriteService;
let productId = 0;

function actor(userId: number, role: string, permissions: string[]): AuthContext {
  const { tenantId, accountId } = tenant;
  return { userId, sessionId: 's', username: `u${userId}`, role, permissions, tenantId, accountId } as AuthContext;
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
  const row = await (db as any)
    .insertInto('users')
    .values({
      tenant_id: tenant.tenantId,
      account_id: tenant.accountId,
      username,
      password_hash: 'x',
      password_salt: 'x',
      role,
      is_active: true,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await (db as any)
    .insertInto('cashier_shifts')
    .values({
      tenant_id: tenant.tenantId,
      account_id: tenant.accountId,
      opened_by: Number(row.id),
      branch_id: tenant.branchId,
      status: 'open',
    })
    .execute();
  return Number(row.id);
}

function payload(price: number, extra: Record<string, unknown> = {}): any {
  return {
    items: [{ productId, qty: 1, price, priceType: 'retail', unitMultiplier: 1 }],
    discount: 0,
    taxRate: 14,
    paymentType: 'cash',
    paymentChannel: 'card',
    payments: [{ paymentChannel: 'card', amount: Number(extra.expectedTotal ?? price) }],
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

async function stored(saleId: number): Promise<{ rate: number; tax: number; total: number; inclusive: boolean }> {
  const row = (await (db as any)
    .selectFrom('sales')
    .selectAll()
    .where('id', '=', saleId)
    .executeTakeFirstOrThrow()) as any;
  return {
    rate: Number(row.tax_rate),
    tax: Number(row.tax_amount),
    total: Number(row.total),
    inclusive: Boolean(row.prices_include_tax),
  };
}

const rejectsCode = (run: () => Promise<unknown>, code: string) =>
  assert.rejects(run, (error: any) => (error?.code === code ? true : (console.error(error), false)), code);

async function main(): Promise<void> {
  db = await bootMigratedDb();
  tenant = await seedVanTenant(db, 't-sale-tax');
  productId = tenant.productIds[0];
  await (db as any)
    .updateTable('branches')
    .set({ default_stock_location_id: tenant.warehouseId })
    .where('id', '=', tenant.branchId)
    .execute();
  const adminId = await insertUser('boss', 'admin');
  const cashierId = await insertUser('till', 'cashier');
  const admin = actor(adminId, 'admin', ['sales']);
  const cashier = actor(cashierId, 'cashier', ['sales', 'canDiscount']);
  await setSetting('taxRate', 14);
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
  );

  // Exemption on create.
  await rejectsCode(() => createSale(cashier, payload(100, { taxRate: 0 })), 'TAX_EXEMPTION_PERMISSION_REQUIRED');
  await rejectsCode(
    () => createSale(cashier, payload(100, { taxRate: 0, managerPin: WRONG_PIN })),
    'MANAGER_AUTH_INVALID',
  );
  const exempt = await createSale(cashier, payload(100, { taxRate: 0, managerPin: PIN }));
  assert.equal((await stored(exempt)).rate, 0);
  const adminExempt = await createSale(admin, payload(100, { taxRate: 0 }));
  assert.equal((await stored(adminExempt)).rate, 0);

  // Tax mode on create: the request's flag is ignored both ways.
  const added = await createSale(cashier, payload(100, { pricesIncludeTax: true, expectedTotal: 114 }));
  assert.deepEqual(await stored(added), { rate: 14, tax: 14, total: 114, inclusive: false });
  await setSetting('taxMode', 'inclusive');
  const within = await createSale(cashier, payload(100, { pricesIncludeTax: false, expectedTotal: 100 }));
  assert.deepEqual(await stored(within), { rate: 14, tax: 12.28, total: 100, inclusive: true });

  // Tax mode on edit: the stored invoice keeps the mode it was issued under.
  const edit = (price: number, extra: Record<string, unknown> = {}) =>
    payload(price, { editReason: 'correction', source: 'pos', ...extra });
  await service.updateSale(added, edit(100, { pricesIncludeTax: true, managerPin: PIN }), cashier);
  assert.deepEqual(await stored(added), { rate: 14, tax: 14, total: 114, inclusive: false });

  // Exemption on edit.
  await rejectsCode(() => service.updateSale(within, edit(100, { taxRate: 0 }), cashier), 'MANAGER_AUTH_REQUIRED');
  await rejectsCode(
    () => service.updateSale(within, edit(100, { taxRate: 0, managerPin: WRONG_PIN }), cashier),
    'MANAGER_AUTH_INVALID',
  );
  await service.updateSale(within, edit(100, { taxRate: 0, managerPin: PIN }), cashier);
  assert.equal((await stored(within)).rate, 0);
  // Already exempt and staying exempt is not a new exemption.
  await service.updateSale(adminExempt, edit(100, { taxRate: 0, managerPin: PIN }), admin);
  assert.equal((await stored(adminExempt)).rate, 0);

  // One rounding: 1059.21 + 12% service 127.11, 14% on top, delivery 15.
  await setSetting('taxMode', 'exclusive');
  await setSetting('restaurantServiceChargeEnabled', true);
  await setSetting('restaurantServiceChargePercent', 12);
  await (db as any).updateTable('products').set({ retail_price: 1059.21 }).where('id', '=', productId).execute();
  const dineIn = { orderType: 'dine_in', tableNumber: '4', deliveryFee: 15, expectedTotal: 1367.4 };
  const bill = await createSale(admin, payload(1059.21, dineIn));
  assert.deepEqual(await stored(bill), { rate: 14, tax: 166.08, total: 1367.4, inclusive: false });
  await service.updateSale(bill, edit(1059.21, { ...dineIn, managerPin: PIN }), admin);
  assert.deepEqual(await stored(bill), { rate: 14, tax: 166.08, total: 1367.4, inclusive: false });

  console.log('sale-tax-authority-and-mode.spec: ok');
  await db.destroy();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

/*
 * On the migrated schema:
 * - creating, re-activating and billing a recurring contract needs sale
 *   authority or an accepted manager PIN; pausing and reading do not;
 * - a contract is refused for a credit-blocked customer or when one invoice
 *   alone exceeds the remaining limit, and billing enforces the same;
 * - quotation conversion follows the tenant tax mode.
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
import { resolveConversionTax } from '../../src/modules/sales/helpers/conversion-tax.helper';
import { CommercialSubscriptionService } from '../../src/modules/sales/services/commercial-subscription.service';
import { QuotationsService } from '../../src/modules/sales/services/quotations.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesWriteService } from '../../src/modules/sales/services/sales-write.service';
import { bootMigratedDb, seedVanTenant, type VanTenant } from '../helpers/migrated-van-tenant';

const PIN = '1234';

let db: Kysely<Database>;
let tenant: VanTenant;

const anyDb = () => db as any;

async function setSetting(key: string, value: unknown): Promise<void> {
  await sql`
    INSERT INTO settings (tenant_id, account_id, key, value)
    VALUES (${tenant.tenantId}, ${tenant.accountId}, ${key}, ${JSON.stringify(value)})
    ON CONFLICT (tenant_id, key) DO UPDATE SET value = excluded.value
  `.execute(db);
  SalesWriteService.invalidateSettingsCache(tenant.tenantId);
}

async function insertUser(username: string, role: string): Promise<AuthContext> {
  const { tenantId, accountId } = tenant;
  const row = await anyDb()
    .insertInto('users')
    .values({ tenant_id: tenantId, account_id: accountId, username, password_hash: 'x', password_salt: 'x', role })
    .returning('id')
    .executeTakeFirstOrThrow();
  const userId = Number(row.id);
  return { userId, sessionId: 's', username, role, permissions: ['sales'], tenantId, accountId } as AuthContext;
}

async function setCustomer(values: Record<string, unknown>): Promise<void> {
  await anyDb().updateTable('customers').set(values).where('id', '=', tenant.customerId).execute();
}

async function count(table: string): Promise<number> {
  const rows = await anyDb().selectFrom(table).selectAll().where('tenant_id', '=', tenant.tenantId).execute();
  return rows.length;
}

const rejectsCode = (run: () => Promise<unknown>, code: string) =>
  assert.rejects(run, (error: any) => error?.code === code, code);

async function main(): Promise<void> {
  db = await bootMigratedDb();
  tenant = await seedVanTenant(db, 't-sub-conv');
  const admin = await insertUser('boss', 'admin');
  const clerk = await insertUser('clerk', 'cashier');
  await setSetting('taxRate', 14);
  await setSetting('managerPin', PIN);

  const finance = new SalesFinanceService(db);
  const posting = new AccountingPostingService(new AccountingTenantFoundationService());
  const subscriptions = new CommercialSubscriptionService(db, finance, posting);
  const dto = (managerPin?: string): any => ({
    customerId: tenant.customerId,
    billingPeriod: 'monthly',
    startDate: '2026-01-01',
    managerPin,
    lines: [{ description: 'Monthly service', quantity: 1, unitPrice: 1000, taxRate: 14 }],
  });

  // Creation approval.
  await rejectsCode(() => subscriptions.createSubscription(clerk, dto()), 'SUBSCRIPTION_APPROVAL_REQUIRED');
  await rejectsCode(() => subscriptions.createSubscription(clerk, dto('9999')), 'MANAGER_AUTH_INVALID');
  assert.equal(await count('commercial_subscriptions'), 0);
  const { subscriptionId } = await subscriptions.createSubscription(clerk, dto(PIN));
  await subscriptions.createSubscription(admin, dto());

  // Pausing and reading stay as they were; re-activating is approved.
  await subscriptions.updateStatus(clerk, subscriptionId, { status: 'paused' });
  assert.equal((await subscriptions.getSubscriptions(clerk)).length, 2);
  await rejectsCode(
    () => subscriptions.updateStatus(clerk, subscriptionId, { status: 'active' }),
    'SUBSCRIPTION_APPROVAL_REQUIRED',
  );
  await subscriptions.updateStatus(clerk, subscriptionId, { status: 'active', managerPin: PIN });
  await subscriptions.updateStatus(admin, subscriptionId, { status: 'active' });

  // Credit at creation: 1140 per invoice.
  await setCustomer({ is_credit_blocked: true });
  await rejectsCode(() => subscriptions.createSubscription(admin, dto()), 'CUSTOMER_CREDIT_BLOCKED');
  await setCustomer({ is_credit_blocked: false, credit_limit: 1139, credit_unlimited: false });
  await rejectsCode(() => subscriptions.createSubscription(admin, dto()), 'CUSTOMER_CREDIT_LIMIT');
  await setCustomer({ credit_limit: 0, credit_unlimited: true });
  await subscriptions.createSubscription(admin, dto());

  // Billing approval, and the ledger's own credit check.
  await rejectsCode(() => subscriptions.generateDueInvoices(clerk), 'SUBSCRIPTION_APPROVAL_REQUIRED');
  await setCustomer({ is_credit_blocked: true });
  const blocked = await subscriptions.generateDueInvoices(clerk, PIN);
  assert.equal(blocked.processedCount, 0);
  assert.equal(blocked.failures.length, 3);
  assert.equal(await count('sales'), 0);
  await setCustomer({ is_credit_blocked: false, credit_limit: 1500, credit_unlimited: false });
  const limited = await subscriptions.generateDueInvoices(admin);
  assert.equal(limited.processedCount, 1, 'only one invoice fits under the limit');
  assert.equal(limited.failures.length, 2);
  await setCustomer({ credit_limit: 0, credit_unlimited: true });

  // Conversion tax: the pure rule.
  assert.deepEqual(resolveConversionTax(100, 0, 14, 2), { taxRate: 0, pricesIncludeTax: false, total: 100 });
  assert.deepEqual(resolveConversionTax(100, 14, 14, 2), { taxRate: 14, pricesIncludeTax: false, total: 114 });
  for (const storedTax of [0, 12.28, 14]) {
    assert.deepEqual(resolveConversionTax(100, storedTax, 14, 2, true), {
      taxRate: 14,
      pricesIncludeTax: true,
      total: 100,
    });
  }
  assert.throws(() => resolveConversionTax(100, 9, 14, 2, true), /CONVERSION_TAX_MISMATCH|ضريبة المستند/);
  assert.deepEqual(resolveConversionTax(100, 0, 0, 2, true), { taxRate: 0, pricesIncludeTax: true, total: 100 });

  // Conversion through the real sale writer on an inclusive tenant.
  await setSetting('taxMode', 'inclusive');
  const authz = new SalesAuthorizationService(db);
  const write = new SalesWriteService(
    db,
    new TransactionHelper(),
    new AuditService(db),
    authz,
    finance,
    new SalesQueryService(db, authz),
    posting,
    new IdempotencyService(db),
    { hasFeature: () => true, hasFeatureForAuth: () => false } as never,
    {} as never,
  );
  await anyDb()
    .insertInto('cashier_shifts')
    .values({
      tenant_id: tenant.tenantId,
      account_id: tenant.accountId,
      opened_by: admin.userId,
      branch_id: tenant.branchId,
      status: 'open',
    })
    .execute();
  await anyDb()
    .updateTable('branches')
    .set({ default_stock_location_id: tenant.warehouseId })
    .where('id', '=', tenant.branchId)
    .execute();
  const quotations = new QuotationsService(db, write);
  for (const [taxAmount, totalAmount] of [
    [0, 100],
    [12.28, 112.28],
    [14, 114],
  ]) {
    const created = (await quotations.createQuotation(
      {
        customerName: 'shop',
        customerId: tenant.customerId,
        branchId: tenant.branchId,
        subtotal: 100,
        discountAmount: 0,
        taxAmount,
        totalAmount,
        items: [
          { productId: tenant.productIds[0], productName: 'p', quantity: 1, unitPrice: 100, discount: 0, total: 100 },
        ],
      } as any,
      admin,
    )) as any;
    const converted = (await quotations.convertToSale(Number(created.quotation.id), admin)) as any;
    const sale = await anyDb()
      .selectFrom('sales')
      .selectAll()
      .where('id', '=', converted.saleId)
      .executeTakeFirstOrThrow();
    assert.deepEqual(
      [Number(sale.total), Number(sale.tax_amount), Number(sale.tax_rate), sale.prices_include_tax],
      [100, 12.28, 14, true],
      `document tax ${taxAmount}`,
    );
  }

  console.log('subscription-approval-and-conversion-tax-mode.spec: ok');
  await db.destroy();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

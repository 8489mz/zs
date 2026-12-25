import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sql } from 'kysely';
import { mapToHttpException } from '../../src/common/mappers/error.mapper';
import { toNumericTenantScope } from '../../src/common/utils/numeric-tenant-scope.util';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { logKyselyQueryError, resolveParameterField } from '../../src/database/query-error-field';
import { AuditService } from '../../src/core/audit/audit.service';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { VanFieldExecutionService } from '../../src/modules/delivery-reps/services/van-field-execution.service';
import { VanPreSalesService } from '../../src/modules/delivery-reps/services/van-pre-sales.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesWriteService } from '../../src/modules/sales/services/sales-write.service';
import { bootMigratedDb, buildRealVanSales, seedVanTenant } from '../helpers/migrated-van-tenant';

/*
 * INV-VAN-NUMERIC-ACCOUNT-SCOPE / INV-DB-ERROR-NAMES-FIELD.
 *
 * Production outage 2026-12-25: every van sale that wrote a GPS trail
 * or a store visit rolled back with 22P02, because those tables carry
 * an INTEGER account_id while the tenant account id is the text
 * `<tenant>:main`. Runs the sale paths on the migrated schema.
 */

const SRC = path.resolve(__dirname, '../../src');
const NUMERIC_SCOPE_TABLES = [
  'van_customer_location_observations',
  'van_rep_live_breadcrumbs',
  'van_store_visits',
  'van_trade_marketing_surveys',
];
/** Integer account_id = a chart-of-accounts reference, not the tenant scope. */
const CHART_ACCOUNT_TABLES = [
  'accounting_cheques',
  'bank_statements',
  'forex_revaluation_lines',
  'journal_entry_lines',
  'subscription_payment_orders',
];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'migrations' ? [] : sourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

function checkSource(): void {
  assert.equal(toNumericTenantScope('acme:main'), 0);
  assert.equal(toNumericTenantScope('7'), 7);
  assert.equal(toNumericTenantScope(Number.NaN), 0);
  assert.equal(toNumericTenantScope(2 ** 31), 0);

  const writer = new RegExp(`insertInto\\('(${NUMERIC_SCOPE_TABLES.join('|')})'(?: as any)?\\)`, 'g');
  let writers = 0;
  for (const file of sourceFiles(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(writer)) {
      // The visit link spreads a shared `values` object built above it.
      const near = text.slice(match.index, match.index + 300).match(/account_id:\s*([^\n]+)/)?.[1];
      const assigned = near ? [near] : [...text.matchAll(/account_id:\s*([^\n]+)/g)].map((found) => found[1]);
      assert.ok(assigned.length > 0, `${path.relative(SRC, file)}: no account_id written`);
      for (const value of assigned)
        assert.match(value, /toNumericTenantScope\(/, `${path.relative(SRC, file)} → ${match[1]}.account_id`);
      writers++;
    }
  }
  assert.ok(writers >= 7, `expected the known writers, found ${writers}`);
  // `Number('acme:main')` is NaN, which Postgres refuses as well.
  assert.doesNotMatch(
    fs.readFileSync(path.join(SRC, 'modules/delivery-reps/van-sales-driver/van-sales-driver-field.ts'), 'utf8'),
    /Number\(driver\.accountId/,
  );
  assert.match(
    fs.readFileSync(path.join(SRC, 'database/database.module.ts'), 'utf8'),
    /log:\s*logKyselyQueryError/,
    'the production Kysely must stamp the rejected column',
  );

  const insert = 'insert into "t" ("a", "b") values ($1, now()), ($2, $3)';
  assert.deepEqual(resolveParameterField(insert, 3), { table: 't', column: 'b' });
  assert.deepEqual(resolveParameterField('update "t" set "a" = $1 where "b" = $2', 2), { table: 't', column: 'b' });
}

async function run(): Promise<void> {
  checkSource();
  const originalError = console.error;
  const db = await bootMigratedDb((event) => {
    console.error = () => undefined;
    try {
      logKyselyQueryError(event as never);
    } finally {
      console.error = originalError;
    }
  });
  const raw = db as any;
  const failures: string[] = [];
  const attempt = async (label: string, work: () => Promise<any>): Promise<any> => {
    try {
      return await work();
    } catch (error: any) {
      failures.push(`${label}: ${error?.code ?? ''} ${error?.message} [${error?.table ?? ''}.${error?.column ?? ''}]`);
      return null;
    }
  };

  const numericColumns = await sql<{ table_name: string }>`
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'account_id' AND data_type NOT IN ('text', 'character varying')
  `.execute(db);
  assert.deepEqual(
    numericColumns.rows.map((row) => row.table_name).sort(),
    [...NUMERIC_SCOPE_TABLES, ...CHART_ACCOUNT_TABLES].sort(),
    'a new non-text account_id column: classify it, and write tenant scope through toNumericTenantScope',
  );

  // Field sales: every tender x customer kind x GPS state.
  const van = buildRealVanSales(db);
  const tenant = await seedVanTenant(db, 'acme');
  const { tenantId, accountId, branchId, warehouseId, repId, tripId, customerId, productIds } = tenant;
  assert.equal(accountId, 'acme:main');
  const lines = productIds.map((productId, index) => ({ productId, qty: 2, unitPrice: index ? 50 : 100 }));
  const gps = { deliveryGpsLat: 30.0444, deliveryGpsLng: 31.2357 };
  let sold = 0;
  const fieldSale = (label: string, body: Record<string, unknown>) =>
    attempt(label, () =>
      van.executeFieldSale(repId, tenantId, accountId, {
        tripId,
        items: lines,
        clientTxId: `sale-${++sold}`,
        ...body,
      } as never),
    );
  const paid: Record<string, number | undefined> = { cash: 300, split: 100 };
  for (const paymentMethod of ['cash', 'card', 'instapay', 'vodafone_cash', 'credit', 'split']) {
    const deferred = paymentMethod === 'credit' || paymentMethod === 'split';
    const buyers: Record<string, Record<string, unknown>> = {
      registered: { customerId },
      ...(deferred ? {} : { walkin: { customerName: 'عميل نقدي ميداني' }, new: {} }),
    };
    for (const [kind, buyer] of Object.entries(buyers))
      for (const located of [true, false]) {
        const label = `${paymentMethod} ${kind} ${located ? 'gps' : 'no-gps'}`;
        const sale = await fieldSale(label, {
          paymentMethod,
          paidAmount: paid[paymentMethod],
          ...(kind === 'new' ? { customerName: `new ${label}` } : buyer),
          ...(located ? gps : { gpsMissingReason: 'timeout' }),
        });
        if (sale) assert.equal(Number(sale.total), 300, label);
      }
  }
  const now = Date.now();
  await fieldSale('offline cash', {
    paymentMethod: 'cash',
    paidAmount: 300,
    customerId,
    offlineCreatedAt: new Date(now - 1000).toISOString(),
    visitStartedAt: new Date(now - 600_000).toISOString(),
    ...gps,
  });

  // The rep app endpoints pass the driver's account id straight on.
  const field = new VanFieldExecutionService(db, { recordSuspicionEvent: async () => undefined } as never);
  const visit = await attempt('check-in', () =>
    field.checkInVisit(tenantId, accountId, repId, { tripId, customerId, latitude: 30, longitude: 31 } as never),
  );
  await fieldSale('sale in open visit', { paymentMethod: 'cash', paidAmount: 300, customerId });
  if (visit) await attempt('check-out', () => field.checkOutVisit(tenantId, visit.visitId, {} as never, repId));
  await attempt('breadcrumb', () =>
    field.recordLiveBreadcrumb(tenantId, accountId, repId, { tripId, latitude: 30, longitude: 31 } as never),
  );
  await attempt('survey', () =>
    field.recordTradeSurvey(tenantId, accountId, repId, {
      tripId,
      customerId,
      surveyType: 'competitor_survey',
    } as never),
  );
  for (const paymentMethod of ['cash', 'instapay', 'bank_transfer'])
    await attempt(`collection ${paymentMethod}`, () =>
      van.recordFieldCollection(repId, tenantId, accountId, {
        tripId,
        customerId,
        amount: 10,
        paymentMethod,
        clientTxId: `collect-${paymentMethod}`,
        gpsLat: 30.0444,
        gpsLng: 31.2357,
      } as never),
    );

  // Dashboard/POS engine and the pre-sales orders that end in it.
  await raw
    .updateTable('branches')
    .set({ default_stock_location_id: warehouseId })
    .where('id', '=', branchId)
    .where('tenant_id', '=', tenantId)
    .execute();
  await raw
    .insertInto('settings')
    .values({ tenant_id: tenantId, account_id: accountId, key: 'vanPreSalesEnabled', value: 'true' })
    .execute();
  const authz = new SalesAuthorizationService(db);
  const pos = new SalesWriteService(
    db,
    new TransactionHelper(),
    new AuditService(db),
    authz,
    new SalesFinanceService(db),
    new SalesQueryService(db, authz),
    new AccountingPostingService(new AccountingTenantFoundationService()),
    new IdempotencyService(db),
    { hasFeature: () => true, hasFeatureForAuth: () => true } as never,
    {} as never,
  );
  const preSales = new VanPreSalesService(db, pos as never);
  const book = (label: string, body: Record<string, unknown>) =>
    attempt(`book ${label}`, () =>
      preSales.createPreSalesOrder(repId, tenantId, accountId, {
        clientTxId: `order-${label.replace(' ', '-')}`,
        warehouseLocationId: warehouseId,
        paymentMethod: 'cash',
        items: lines,
        ...body,
      } as never),
    );
  await book('new customer', { customerName: 'pre-sales newcomer' });
  // This rep has no linked user login: created_by must be NULL, not 0.
  for (const paymentMethod of ['cash', 'card', 'instapay', 'wallet', 'credit']) {
    const order = await book(paymentMethod, { customerId });
    if (!order) continue;
    await raw
      .updateTable('sales_orders')
      .set({ status: 'loaded', assigned_rep_id: repId })
      .where('id', '=', order.orderId)
      .where('tenant_id', '=', tenantId)
      .execute();
    await attempt(`deliver ${paymentMethod}`, () =>
      preSales.deliverPreSalesOrder(repId, tenantId, accountId, order.orderId, { tripId, paymentMethod } as never),
    );
  }

  const user = await raw
    .insertInto('users')
    .values({
      tenant_id: tenantId,
      account_id: accountId,
      username: 'cashier',
      password_hash: 'x',
      password_salt: 'x',
      role: 'admin',
      is_active: true,
      default_branch_id: branchId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await raw
    .insertInto('cashier_shifts')
    .values({
      tenant_id: tenantId,
      account_id: accountId,
      doc_no: 'S-1',
      opened_by: user.id,
      status: 'open',
      branch_id: branchId,
      location_id: warehouseId,
      opening_cash: 0,
      expected_cash: 0,
    })
    .execute();
  const auth = {
    userId: Number(user.id),
    sessionId: 's',
    username: 'cashier',
    role: 'admin',
    permissions: ['sales', 'accounting', 'canEditPrice', 'canDiscount'],
    tenantId,
    accountId,
  };
  for (const channel of ['cash', 'card', 'wallet', 'instapay', 'bank_transfer', 'credit']) {
    const credit = channel === 'credit';
    await attempt(`pos ${channel}`, () =>
      pos.createSale(
        {
          items: lines.map((line) => ({ ...line, price: line.unitPrice, priceType: 'retail', unitMultiplier: 1 })),
          discount: 0,
          taxRate: 0,
          branchId: branchId,
          locationId: warehouseId,
          source: 'pos',
          customerId: credit ? customerId : undefined,
          paymentType: credit ? 'credit' : 'cash',
          paymentChannel: channel,
          payments: credit ? [] : [{ paymentChannel: channel, amount: 300 }],
          tenderedAmount: channel === 'cash' ? 300 : 0,
        } as never,
        auth as never,
      ),
    );
  }
  assert.deepEqual(failures, [], `refused sale paths:\n${failures.join('\n')}`);

  for (const table of NUMERIC_SCOPE_TABLES) {
    const rows = await raw.selectFrom(table).select('account_id').where('tenant_id', '=', tenantId).execute();
    assert.ok(rows.length > 0, `${table} was written`);
    assert.ok(
      rows.every((row: any) => Number(row.account_id) === 0),
      `${table} stores scope 0`,
    );
  }
  const newcomers = await raw
    .selectFrom('customers')
    .select(['phone', 'address'])
    .where('tenant_id', '=', tenantId)
    .where('name', 'like', '%new%')
    .execute();
  assert.ok(newcomers.length >= 9);
  assert.ok(newcomers.every((row: any) => row.phone === '' && row.address === ''));

  // A refused value names its field all the way to the rep's screen.
  const refused = await raw
    .insertInto('van_rep_live_breadcrumbs')
    .values({
      tenant_id: tenantId,
      account_id: 'other:main',
      rep_id: repId,
      trip_id: tripId,
      latitude: 1,
      longitude: 2,
    })
    .execute()
    .then(
      () => null,
      (error: unknown) => error,
    );
  assert.equal(refused?.code, '22P02');
  const response = mapToHttpException(refused).getResponse() as { message: string };
  assert.equal(
    response.message,
    'قيمة غير صحيحة في حقل «معرّف حساب المنشأة» (account_id). راجع القيمة ثم أعد المحاولة.',
  );
  await db.destroy();
}

run().then(
  () => {
    process.stdout.write('van-sale-real-schema.spec.ts passed\n');
    process.exit(0);
  },
  (error) => {
    console.error(error);
    process.exit(1);
  },
);

/*
 * Priority 4A: Backward-compatible Tier-1 Idempotency Coverage.
 *
 * WHAT THIS SPEC PROVES (real IdempotencyInterceptor, real IdempotencyService,
 * and real migration 2040000000357 on PGlite — zero mocks of idempotency):
 * 1. Migration 2040000000357 widens operation_executions.operation_type
 *    (VARCHAR(50) -> VARCHAR(200)) and idempotency_key (VARCHAR(100) -> VARCHAR(160))
 *    idempotently so long Tier-1 routes (>50 chars) never fail with 22001.
 * 2. Zero duplication: sending the same financial operation twice with the same
 *    x-idempotency-key returns the identical response and writes exactly ONE
 *    journal/treasury record; concurrent in-flight double-click receives 409.
 * 3. Strict tenant isolation: tenantA and tenantB using the exact same
 *    x-idempotency-key on the same route never collide and each produce their
 *    own single financial record and cached replay.
 * 4. Mandatory backward compatibility: requests omitting x-idempotency-key (or
 *    sending whitespace) succeed normally (no 400) without touching
 *    operation_executions.
 * 5. Driver-portal executeIdempotent path (VanSalesController.settleTrip /
 *    submitTripSettlement and DriverPortalController.settleOrder) enforces the
 *    exact same zero-duplication, tenant-isolation, and keyless compatibility.
 * 6. Wiring pins across all 6 Tier-1 modules (sales, cash-drawer, delivery-reps,
 *    purchases, storefront, accounting) confirm new interceptor coverage without
 *    disturbing existing requestKey / clientTxId / purchases.controller.ts paths.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { ConflictException } from '@nestjs/common';
import { defer, lastValueFrom, timer } from 'rxjs';
import { switchMap } from 'rxjs/operators';
import { Database } from '../../src/database/database.types';
import { IdempotencyInterceptor } from '../../src/core/idempotency/idempotency.interceptor';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { migration as widenOperationTypeMigration } from '../../src/database/migrations/2040000000357_operation_executions_operation_type_length';

function makeRequest(opts: {
  tenantId: string;
  accountId: string;
  userId?: number;
  key?: string;
  method?: string;
  path?: string;
  body?: Record<string, unknown>;
  params?: Record<string, unknown>;
}): any {
  const headers: Record<string, string> = {};
  if (opts.key !== undefined) {
    headers['x-idempotency-key'] = opts.key;
  }
  return {
    headers,
    authContext: {
      tenantId: opts.tenantId,
      accountId: opts.accountId,
      userId: opts.userId ?? 1,
    },
    method: opts.method || 'POST',
    route: { path: opts.path || '/api/v1/cashier-shifts/:id/cash-movements/:movementId/reverse' },
    path: opts.path || '/api/v1/cashier-shifts/:id/cash-movements/:movementId/reverse',
    body: opts.body || {},
    params: opts.params || {},
  };
}

function makeContext(req: any): any {
  return { switchToHttp: () => ({ getRequest: () => req }) };
}

function assertMethodHasInterceptor(source: string, label: string, methodSignaturePrefix: string): void {
  const methodIdx = source.indexOf(methodSignaturePrefix);
  assert.ok(methodIdx > 0, `${label}: method '${methodSignaturePrefix}' not found`);
  const routeIdx = Math.max(
    source.lastIndexOf('@Post(', methodIdx),
    source.lastIndexOf('@Put(', methodIdx),
    source.lastIndexOf('@Patch(', methodIdx),
    source.lastIndexOf('@Delete(', methodIdx),
  );
  assert.ok(routeIdx > 0, `${label}: route decorator for '${methodSignaturePrefix}' not found`);
  assert.ok(
    source.slice(routeIdx, methodIdx).includes('@UseInterceptors(IdempotencyInterceptor)'),
    `${label}: '${methodSignaturePrefix}' is missing @UseInterceptors(IdempotencyInterceptor)`,
  );
}

function assertMethodHasNoInterceptor(source: string, label: string, methodSignaturePrefix: string): void {
  const methodIdx = source.indexOf(methodSignaturePrefix);
  assert.ok(methodIdx > 0, `${label}: method '${methodSignaturePrefix}' not found`);
  const routeIdx = Math.max(
    source.lastIndexOf('@Post(', methodIdx),
    source.lastIndexOf('@Put(', methodIdx),
    source.lastIndexOf('@Patch(', methodIdx),
  );
  assert.ok(routeIdx > 0, `${label}: route decorator for '${methodSignaturePrefix}' not found`);
  assert.ok(
    !source.slice(routeIdx, methodIdx).includes('@UseInterceptors(IdempotencyInterceptor)'),
    `${label}: '${methodSignaturePrefix}' must keep its dedicated requestKey mechanism without duplicating IdempotencyInterceptor`,
  );
}

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });

  try {
    // Pre-migration operation_executions shape (migration 2028000000007 + 0347):
    // operation_type starts as VARCHAR(50), idempotency_key as VARCHAR(100).
    await pg.exec(`
      CREATE TABLE operation_executions (
        id serial PRIMARY KEY,
        tenant_id varchar(50) NOT NULL,
        account_id varchar(50) NOT NULL,
        idempotency_key varchar(100) NOT NULL,
        operation_type varchar(50) NOT NULL,
        status varchar(50) NOT NULL,
        request_hash varchar(255) NOT NULL,
        document_id varchar(100),
        response_payload text,
        error_code varchar(100),
        created_by_user_id bigint,
        created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        completed_at timestamp
      );
      CREATE UNIQUE INDEX idx_operation_executions_unique
        ON operation_executions (tenant_id, account_id, idempotency_key, operation_type);

      CREATE TABLE spec_financial_entries (
        id serial PRIMARY KEY,
        tenant_id text NOT NULL,
        kind text NOT NULL,
        amount numeric NOT NULL
      );
    `);

    // 1. Apply migration 2040000000357 twice to verify widening + idempotency.
    await widenOperationTypeMigration.up(db as never);
    await widenOperationTypeMigration.up(db as never);
    const colLens = await sql<{ column_name: string; character_maximum_length: number }>`
      SELECT column_name, character_maximum_length
      FROM information_schema.columns
      WHERE table_name = 'operation_executions'
        AND column_name IN ('operation_type', 'idempotency_key')
      ORDER BY column_name ASC
    `.execute(db);
    assert.deepEqual(
      colLens.rows.map((r) => [r.column_name, Number(r.character_maximum_length)]),
      [
        ['idempotency_key', 160],
        ['operation_type', 200],
      ],
      'migration 0357 must widen operation_type to 200 and idempotency_key to 160',
    );
    console.log('  [1] migration 0357 column widening & idempotency passed');

    const idempotency = new IdempotencyService(db as never);
    const interceptor = new IdempotencyInterceptor(idempotency);
    const callThrough = (req: any, handler: any): Promise<any> =>
      lastValueFrom(interceptor.intercept(makeContext(req), handler) as any);

    const countEntries = async (tenantId?: string): Promise<number> => {
      const res = tenantId
        ? await sql<{
            n: string;
          }>`SELECT COUNT(*)::text AS n FROM spec_financial_entries WHERE tenant_id = ${tenantId}`.execute(db)
        : await sql<{ n: string }>`SELECT COUNT(*)::text AS n FROM spec_financial_entries`.execute(db);
      return Number(res.rows[0]?.n || 0);
    };

    const countOps = async (key: string): Promise<number> => {
      const res = await sql<{
        n: string;
      }>`SELECT COUNT(*)::text AS n FROM operation_executions WHERE idempotency_key = ${key}`.execute(db);
      return Number(res.rows[0]?.n || 0);
    };

    // 2. Zero duplication on long (>50 char) Tier-1 route + concurrent double-click protection.
    {
      let calls = 0;
      const longRoute = '/api/v1/cashier-shifts/:id/cash-movements/:movementId/reverse';
      assert.ok(`POST:${longRoute}`.length > 50, 'route must exceed legacy varchar(50) limit');

      const handler = (tenantId: string, kind: string, amount: number) => ({
        handle: () =>
          defer(async () => {
            calls += 1;
            const ins = await sql<{ id: number }>`
              INSERT INTO spec_financial_entries (tenant_id, kind, amount)
              VALUES (${tenantId}, ${kind}, ${amount})
              RETURNING id
            `.execute(db);
            return { ok: true, entryId: Number(ins.rows[0].id), tenantId, amount };
          }),
      });

      const req = makeRequest({
        tenantId: 'tenant-A',
        accountId: 'acc-A',
        key: 'idem-tier1-dup-001',
        method: 'POST',
        path: longRoute,
        body: { reason: 'خطأ في الإدخال' },
        params: { id: '12', movementId: '88' },
      });

      const res1 = await callThrough(req, handler('tenant-A', 'drawer_reverse', 250));
      const res2 = await callThrough(req, handler('tenant-A', 'drawer_reverse', 250));
      assert.deepEqual(res2, res1, 'replayed response must equal the original response');
      assert.equal(calls, 1, 'handler must execute exactly once for duplicate x-idempotency-key');
      assert.equal(await countEntries('tenant-A'), 1, 'exactly one financial entry must be written');

      // Concurrent double-click while first request is still processing => 409, still 1 entry.
      let slowCalls = 0;
      const slowHandler = {
        handle: () =>
          timer(200).pipe(
            switchMap(() =>
              defer(async () => {
                slowCalls += 1;
                const ins = await sql<{ id: number }>`
                  INSERT INTO spec_financial_entries (tenant_id, kind, amount)
                  VALUES ('tenant-A', 'sale_payment_adjustment', 400)
                  RETURNING id
                `.execute(db);
                return { ok: true, entryId: Number(ins.rows[0].id) };
              }),
            ),
          ),
      };
      const raceReq = makeRequest({
        tenantId: 'tenant-A',
        accountId: 'acc-A',
        key: 'idem-tier1-race-001',
        method: 'POST',
        path: '/api/sales/:id/payment-adjustment',
        body: { payments: [{ paymentChannel: 'cash', amount: 400 }], reason: 'تعديل دفع' },
        params: { id: '55' },
      });
      const settled = await Promise.allSettled([callThrough(raceReq, slowHandler), callThrough(raceReq, slowHandler)]);
      const fulfilled = settled.filter((r) => r.status === 'fulfilled');
      const rejected = settled.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1, 'exactly one concurrent call must succeed');
      assert.equal(rejected.length, 1, 'second concurrent call must reject');
      assert.ok((rejected[0] as PromiseRejectedResult).reason instanceof ConflictException);
      assert.equal(slowCalls, 1, 'concurrent duplicate must not execute handler twice');
      assert.equal(await countEntries('tenant-A'), 2, 'only one additional entry written for the raced op');
      console.log('  [2] duplicate replay & concurrent double-click protection passed');
    }

    // 3. Tenant isolation: tenantA and tenantB using the exact same x-idempotency-key never collide.
    {
      const sharedKey = 'shared-uuid-across-tenants-001';
      let callsA = 0;
      let callsB = 0;
      const makeTenantHandler = (tenantId: string, onCall: () => void) => ({
        handle: () =>
          defer(async () => {
            onCall();
            const ins = await sql<{ id: number }>`
              INSERT INTO spec_financial_entries (tenant_id, kind, amount)
              VALUES (${tenantId}, 'manual_journal', 500)
              RETURNING id
            `.execute(db);
            return { ok: true, tenantId, entryId: Number(ins.rows[0].id) };
          }),
      });

      const reqA = makeRequest({
        tenantId: 'tenant-iso-A',
        accountId: 'acc-shared',
        key: sharedKey,
        method: 'POST',
        path: '/api/accounting/journal-entries',
        body: { description: 'قيد تسوية', lines: [{ accountId: 1110, debit: 500, credit: 0 }] },
      });
      const reqB = makeRequest({
        tenantId: 'tenant-iso-B',
        accountId: 'acc-shared',
        key: sharedKey,
        method: 'POST',
        path: '/api/accounting/journal-entries',
        body: { description: 'قيد تسوية', lines: [{ accountId: 1110, debit: 500, credit: 0 }] },
      });

      const resA1 = await callThrough(
        reqA,
        makeTenantHandler('tenant-iso-A', () => (callsA += 1)),
      );
      const resB1 = await callThrough(
        reqB,
        makeTenantHandler('tenant-iso-B', () => (callsB += 1)),
      );
      assert.equal(resA1.tenantId, 'tenant-iso-A');
      assert.equal(resB1.tenantId, 'tenant-iso-B');
      assert.notEqual(resA1.entryId, resB1.entryId, 'tenants must create separate financial entries');
      assert.equal(callsA, 1);
      assert.equal(callsB, 1);
      assert.equal(await countOps(sharedKey), 2, 'each tenant has its own isolated operation_executions row');

      // Replaying each tenant replays only its own cached response.
      const resA2 = await callThrough(
        reqA,
        makeTenantHandler('tenant-iso-A', () => (callsA += 1)),
      );
      const resB2 = await callThrough(
        reqB,
        makeTenantHandler('tenant-iso-B', () => (callsB += 1)),
      );
      assert.deepEqual(resA2, resA1);
      assert.deepEqual(resB2, resB1);
      assert.equal(callsA, 1);
      assert.equal(callsB, 1);
      assert.equal(await countEntries('tenant-iso-A'), 1);
      assert.equal(await countEntries('tenant-iso-B'), 1);
      console.log('  [3] tenant isolation (tenantA vs tenantB same key) passed');
    }

    // 4. Backward compatibility: omitted or blank x-idempotency-key succeeds normally (no 400).
    {
      let keylessCalls = 0;
      const keylessHandler = {
        handle: () =>
          defer(async () => {
            keylessCalls += 1;
            const ins = await sql<{ id: number }>`
              INSERT INTO spec_financial_entries (tenant_id, kind, amount)
              VALUES ('tenant-legacy', 'storefront_convert', 150)
              RETURNING id
            `.execute(db);
            return { ok: true, saleId: Number(ins.rows[0].id) };
          }),
      };

      const noHeaderReq = makeRequest({
        tenantId: 'tenant-legacy',
        accountId: 'acc-legacy',
        method: 'POST',
        path: '/api/storefront/admin/orders/:id/convert-to-sale',
        body: { deliveryRepId: 3 },
        params: { id: '77' },
      });
      const blankHeaderReq = makeRequest({
        tenantId: 'tenant-legacy',
        accountId: 'acc-legacy',
        key: '   ',
        method: 'POST',
        path: '/api/storefront/admin/orders/:id/convert-to-sale',
        body: { deliveryRepId: 3 },
        params: { id: '77' },
      });

      const r1 = await callThrough(noHeaderReq, keylessHandler);
      const r2 = await callThrough(blankHeaderReq, keylessHandler);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(keylessCalls, 2, 'keyless/blank-header requests must pass through without 400');
      assert.equal(await countEntries('tenant-legacy'), 2);
      const legacyOps = await sql<{ n: string }>`
        SELECT COUNT(*)::text AS n FROM operation_executions WHERE tenant_id = 'tenant-legacy'
      `.execute(db);
      assert.equal(Number(legacyOps.rows[0]?.n || 0), 0, 'keyless calls must not write operation_executions rows');
      console.log('  [4] backward compatibility (omitted & blank header pass-through, no 400) passed');
    }

    // 5. Driver-portal executeIdempotent path (zero dup, tenant isolation, keyless backward-compat).
    {
      let driverCallsA = 0;
      let driverCallsB = 0;
      const runDriverSettle = (tenantId: string, accountId: string, key: string | undefined, onCall: () => void) =>
        idempotency.executeIdempotent(
          {
            tenantId,
            accountId,
            idempotencyKey: key,
            operationType: 'POST:/api/driver-portal/van-sales/trips/settle',
            payload: { tripId: 9, countedCash: 1200, repId: 4 },
          },
          async () => {
            onCall();
            const ins = await sql<{ id: number }>`
              INSERT INTO spec_financial_entries (tenant_id, kind, amount)
              VALUES (${tenantId}, 'van_trip_settle', 1200)
              RETURNING id
            `.execute(db);
            return { ok: true, tripId: 9, settlementEntryId: Number(ins.rows[0].id), tenantId };
          },
        );

      const dA1 = await runDriverSettle('tenant-drv-A', 'acc-1', 'driver-settle-key-1', () => (driverCallsA += 1));
      const dA2 = await runDriverSettle('tenant-drv-A', 'acc-1', 'driver-settle-key-1', () => (driverCallsA += 1));
      assert.deepEqual(dA2, dA1);
      assert.equal(driverCallsA, 1);
      assert.equal(await countEntries('tenant-drv-A'), 1);

      const dB1 = await runDriverSettle('tenant-drv-B', 'acc-1', 'driver-settle-key-1', () => (driverCallsB += 1));
      assert.equal(dB1.tenantId, 'tenant-drv-B');
      assert.equal(driverCallsB, 1);
      assert.equal(await countEntries('tenant-drv-B'), 1);

      // Backward compatibility when live van phone sends no x-idempotency-key header.
      const dLegacy = await runDriverSettle('tenant-drv-A', 'acc-1', undefined, () => (driverCallsA += 1));
      assert.equal(dLegacy.ok, true);
      assert.equal(driverCallsA, 2);
      console.log('  [5] driver-portal executeIdempotent (dup, tenant isolation, keyless compat) passed');
    }

    // 6. Controller wiring pins across all 6 Tier-1 modules.
    {
      const srcRoot = join(__dirname, '../../src/modules');

      const salesCtrl = readFileSync(join(srcRoot, 'sales/sales.controller.ts'), 'utf8');
      assertMethodHasInterceptor(salesCtrl, 'sales', '  createSale(');
      assertMethodHasInterceptor(salesCtrl, 'sales', '  cancelSale(');
      assertMethodHasInterceptor(salesCtrl, 'sales', '  updateSale(');
      assertMethodHasInterceptor(salesCtrl, 'sales', '  adjustSalePayments(');

      const drawerCtrl = readFileSync(join(srcRoot, 'cash-drawer/cash-drawer.controller.ts'), 'utf8');
      assertMethodHasInterceptor(drawerCtrl, 'cash-drawer', '  open(');
      assertMethodHasNoInterceptor(drawerCtrl, 'cash-drawer', '  movement(');
      assertMethodHasInterceptor(drawerCtrl, 'cash-drawer', '  reverseMovement(');
      assertMethodHasInterceptor(drawerCtrl, 'cash-drawer', '  close(');
      assertMethodHasInterceptor(drawerCtrl, 'cash-drawer', '  reviewClose(');

      const vanAdminCtrl = readFileSync(join(srcRoot, 'delivery-reps/van-sales-admin.controller.ts'), 'utf8');
      assertMethodHasInterceptor(vanAdminCtrl, 'van-sales-admin', '  async settleTripAdmin(');
      assertMethodHasInterceptor(vanAdminCtrl, 'van-sales-admin', '  async approveReturn(');
      assertMethodHasInterceptor(vanAdminCtrl, 'van-sales-admin', '  async rejectReturn(');
      assertMethodHasInterceptor(vanAdminCtrl, 'van-sales-admin', '  async settleRepCommission(');
      assertMethodHasInterceptor(vanAdminCtrl, 'van-sales-admin', '  async settleRepFinancialItem(');

      const repsCtrl = readFileSync(join(srcRoot, 'delivery-reps/delivery-reps.controller.ts'), 'utf8');
      assertMethodHasInterceptor(repsCtrl, 'delivery-reps', '  settleOrder(');
      assertMethodHasInterceptor(repsCtrl, 'delivery-reps', '  settlePartialOrder(');
      assertMethodHasInterceptor(repsCtrl, 'delivery-reps', '  settleAllOrders(');

      const vanDriverCtrl = readFileSync(join(srcRoot, 'delivery-reps/van-sales.controller.ts'), 'utf8');
      assert.ok(
        vanDriverCtrl.includes("@Headers('x-idempotency-key')"),
        'van-sales driver settle reads x-idempotency-key',
      );
      const vanDriverSettleSlice = readFileSync(
        join(srcRoot, 'delivery-reps/van-sales-driver/van-sales-driver-trips-settle.ts'),
        'utf8',
      );
      assert.ok(vanDriverSettleSlice.includes('executeIdempotent('), 'driver settle slice uses executeIdempotent');
      const driverPortalCtrl = readFileSync(join(srcRoot, 'delivery-reps/driver-portal.controller.ts'), 'utf8');
      assert.ok(driverPortalCtrl.includes('executeIdempotent('), 'driver portal settleOrder uses executeIdempotent');

      const grnCtrl = readFileSync(join(srcRoot, 'purchases/controllers/goods-receipt.controller.ts'), 'utf8');
      assertMethodHasInterceptor(grnCtrl, 'goods-receipt', '  createReceipt(');
      assertMethodHasInterceptor(grnCtrl, 'goods-receipt', '  createBillFromReceipts(');
      assertMethodHasInterceptor(grnCtrl, 'goods-receipt', '  postReceipt(');
      assertMethodHasInterceptor(grnCtrl, 'goods-receipt', '  verifyThreeWayMatch(');

      const poCtrl = readFileSync(join(srcRoot, 'purchases/controllers/purchase-orders.controller.ts'), 'utf8');
      assertMethodHasInterceptor(poCtrl, 'purchase-orders', '  createOrder(');
      assertMethodHasInterceptor(poCtrl, 'purchase-orders', '  confirmOrder(');
      assertMethodHasInterceptor(poCtrl, 'purchase-orders', '  convertToBill(');
      assertMethodHasInterceptor(poCtrl, 'purchase-orders', '  cancelOrder(');

      const sfCtrl = readFileSync(join(srcRoot, 'storefront/storefront-merchant.controller.ts'), 'utf8');
      assertMethodHasInterceptor(sfCtrl, 'storefront', '  convertToSale(');

      const accCtrl = readFileSync(join(srcRoot, 'accounting/accounting.controller.ts'), 'utf8');
      assertMethodHasInterceptor(accCtrl, 'accounting', '  createJournalEntry(');
      assertMethodHasInterceptor(accCtrl, 'accounting', '  reverseJournalEntry(');
      assertMethodHasInterceptor(accCtrl, 'accounting', '  createCheque(');
      assertMethodHasInterceptor(accCtrl, 'accounting', '  updateChequeStatus(');

      const arCtrl = readFileSync(join(srcRoot, 'accounting/ar-collections.controller.ts'), 'utf8');
      assertMethodHasInterceptor(arCtrl, 'ar-collections', '  async syncCollections(');
      assertMethodHasInterceptor(arCtrl, 'ar-collections', '  async logInteraction(');
      assertMethodHasInterceptor(arCtrl, 'ar-collections', '  async recordPromiseToPay(');
      assertMethodHasInterceptor(arCtrl, 'ar-collections', '  async toggleCreditBlock(');

      console.log('  [6] Tier-1 controller wiring pins passed');
    }

    console.log('tier1-idempotency-coverage-4a: all checks passed');
  } finally {
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

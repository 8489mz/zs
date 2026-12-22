/*
 * Core Pack 2, Axis D: mandatory idempotency, opt-in per route.
 *
 * WHAT THIS PINS (real IdempotencyInterceptor + real
 * IdempotencyService on PGlite, real @RequireIdempotencyKey metadata
 * on a stand-in controller — no mocks of the mechanism):
 * 1. A marked route without x-idempotency-key (or a blank one) is
 *    rejected fail-closed with IDEMPOTENCY_KEY_REQUIRED / 400 and
 *    the handler never runs.
 * 2. A marked route with a key executes ONCE: the same key + body
 *    replayed returns the same response, handler still ran once.
 * 3. An unmarked route without a key still works every time —
 *    no global flip, cashier/POS shape unchanged.
 * 4. assertIdempotencyKeyPresent (the service-keyed enforcement for
 *    purchase create + customer/supplier payments) throws the same
 *    specific error and returns the trimmed key.
 * 5. WIRING PINS: exactly the proven-stable routes carry the marker;
 *    POS createSale, GRN bills (no frontend caller) and PO
 *    confirm/cancel (outside Axis D scope) do not.
 *
 * Run: npx ts-node test/critical/idempotency-required-key.spec.ts
 * (from backend/).
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Reflector } from '@nestjs/core';
import { defer, lastValueFrom } from 'rxjs';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { IdempotencyInterceptor } from '../../src/core/idempotency/idempotency.interceptor';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import {
  RequireIdempotencyKey,
  assertIdempotencyKeyPresent,
} from '../../src/core/idempotency/require-idempotency-key.decorator';

const TENANT = 't-axis-d';
const ACCOUNT = 'a-axis-d';

class StandInController {
  @RequireIdempotencyKey()
  markedRoute(): void {}

  unmarkedRoute(): void {}
}

function makeContext(handler: (...args: never[]) => unknown, req: Record<string, unknown>): never {
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => handler,
    getClass: () => StandInController,
  } as never;
}

function makeRequest(key?: string): Record<string, unknown> {
  return {
    headers: key === undefined ? {} : { 'x-idempotency-key': key },
    authContext: { tenantId: TENANT, accountId: ACCOUNT, userId: 7 },
    method: 'POST',
    route: { path: '/api/returns' },
    path: '/api/returns',
    body: { amount: 100 },
    params: {},
  };
}

function methodBlock(source: string, methodName: string): string {
  const methodIdx = source.indexOf(`  ${methodName}(`);
  assert.ok(methodIdx > 0, `method ${methodName} not found`);
  const routeIdx = Math.max(
    source.lastIndexOf('@Post(', methodIdx),
    source.lastIndexOf('@Put(', methodIdx),
    source.lastIndexOf('@Patch(', methodIdx),
  );
  assert.ok(routeIdx > 0, `route decorator for ${methodName} not found`);
  return source.slice(routeIdx, methodIdx);
}

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await db.schema
      .createTable('operation_executions')
      .addColumn('id', 'serial', (col) => col.primaryKey())
      .addColumn('tenant_id', 'varchar(50)', (col) => col.notNull())
      .addColumn('account_id', 'varchar(50)', (col) => col.notNull())
      .addColumn('idempotency_key', 'varchar(100)', (col) => col.notNull())
      .addColumn('operation_type', 'varchar(255)', (col) => col.notNull())
      .addColumn('status', 'varchar(50)', (col) => col.notNull())
      .addColumn('request_hash', 'varchar(255)', (col) => col.notNull())
      .addColumn('document_id', 'varchar(100)')
      .addColumn('response_payload', 'text')
      .addColumn('error_code', 'varchar(100)')
      .addColumn('created_by_user_id', 'integer')
      .addColumn('created_at', 'timestamp', (col) => col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`))
      .addColumn('updated_at', 'timestamp', (col) => col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`))
      .addColumn('completed_at', 'timestamp')
      .execute();
    await db.schema
      .createIndex('idx_operation_executions_unique')
      .on('operation_executions')
      .columns(['tenant_id', 'account_id', 'idempotency_key', 'operation_type'])
      .unique()
      .execute();

    const interceptor = new IdempotencyInterceptor(new IdempotencyService(db as never), new Reflector());
    // Same interceptor without Reflector (direct construction) must
    // stay fail-closed via the direct metadata read.
    const bareInterceptor = new IdempotencyInterceptor(new IdempotencyService(db as never));

    let calls = 0;
    const handler = {
      handle: () =>
        defer(async () => {
          calls += 1;
          return { ok: true, documentId: 42, calls };
        }),
    };

    // 1. Marked route, missing and blank key: rejected, handler untouched.
    for (const key of [undefined, '   ']) {
      await assert.rejects(
        lastValueFrom(
          interceptor.intercept(makeContext(StandInController.prototype.markedRoute, makeRequest(key)), handler),
        ),
        (err: any) => {
          assert.equal(err.getStatus(), 400);
          assert.equal(err.getResponse().code, 'IDEMPOTENCY_KEY_REQUIRED');
          assert.match(err.getResponse().message, /x-idempotency-key header is required/);
          return true;
        },
      );
    }
    await assert.rejects(
      lastValueFrom(
        bareInterceptor.intercept(makeContext(StandInController.prototype.markedRoute, makeRequest()), handler),
      ),
      (err: any) => err.getResponse().code === 'IDEMPOTENCY_KEY_REQUIRED',
    );
    assert.equal(calls, 0, 'marked route without key must never reach the handler');

    // 2. Marked route with a key: executes once, replay returns the same response.
    const first = await lastValueFrom(
      interceptor.intercept(makeContext(StandInController.prototype.markedRoute, makeRequest('axis-d-key-1')), handler),
    );
    const replay = await lastValueFrom(
      interceptor.intercept(makeContext(StandInController.prototype.markedRoute, makeRequest('axis-d-key-1')), handler),
    );
    assert.equal(calls, 1, 'same key + body must execute the handler exactly once');
    assert.deepEqual(replay, first, 'replay must return the stored response');

    // 3. Unmarked route without a key: unchanged, runs every time.
    const unmarked1 = await lastValueFrom(
      interceptor.intercept(makeContext(StandInController.prototype.unmarkedRoute, makeRequest()), handler),
    );
    const unmarked2 = await lastValueFrom(
      interceptor.intercept(makeContext(StandInController.prototype.unmarkedRoute, makeRequest()), handler),
    );
    assert.equal(calls, 3, 'unmarked route without key must keep pass-through behaviour');
    assert.notDeepEqual(unmarked2, unmarked1);

    // 4. Service-keyed enforcement helper.
    assert.equal(assertIdempotencyKeyPresent('  abc  '), 'abc');
    for (const bad of [undefined, '', '   ']) {
      assert.throws(
        () => assertIdempotencyKeyPresent(bad),
        (err: any) => err.getStatus() === 400 && err.getResponse().code === 'IDEMPOTENCY_KEY_REQUIRED',
      );
    }

    // 5. Wiring pins: marked = proven-stable routes only.
    const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
    const marked: Array<[string, string]> = [
      ['../../src/modules/purchases/controllers/purchase-orders.controller.ts', 'createOrder'],
      ['../../src/modules/purchases/controllers/purchase-orders.controller.ts', 'convertToBill'],
      ['../../src/modules/purchases/controllers/goods-receipt.controller.ts', 'createReceipt'],
      ['../../src/modules/purchases/controllers/goods-receipt.controller.ts', 'postReceipt'],
      ['../../src/modules/sales/sales.controller.ts', 'createSale'],
      ['../../src/modules/sales/sales.controller.ts', 'adjustSalePayments'],
      ['../../src/modules/sales/sales.controller.ts', 'cancelSale'],
      ['../../src/modules/sales/sales.controller.ts', 'updateSale'],
      ['../../src/modules/returns/returns.controller.ts', 'createReturn'],
      ['../../src/modules/purchases/purchases.controller.ts', 'createPurchase'],
      ['../../src/modules/purchases/purchases.controller.ts', 'createSupplierPayment'],
      ['../../src/modules/purchases/purchases.controller.ts', 'createCustomerPayment'],
    ];
    for (const [file, method] of marked) {
      assert.ok(
        methodBlock(read(file), method).includes('@RequireIdempotencyKey()'),
        `${method} must carry @RequireIdempotencyKey()`,
      );
    }
    const unmarked: Array<[string, string]> = [
      // No frontend caller today.
      ['../../src/modules/purchases/controllers/goods-receipt.controller.ts', 'createBillFromReceipts'],
      // Outside Axis D scope (proven stable, gate in a later axis if ordered).
      ['../../src/modules/purchases/controllers/purchase-orders.controller.ts', 'confirmOrder'],
      ['../../src/modules/purchases/controllers/purchase-orders.controller.ts', 'cancelOrder'],
    ];
    for (const [file, method] of unmarked) {
      assert.ok(
        !methodBlock(read(file), method).includes('@RequireIdempotencyKey()'),
        `${method} must NOT carry @RequireIdempotencyKey()`,
      );
    }
    // Service-keyed routes keep the single reservation point: marker +
    // assert, and still no interceptor on those three handlers.
    const purchasesSource = read('../../src/modules/purchases/purchases.controller.ts');
    for (const method of ['createPurchase', 'createSupplierPayment', 'createCustomerPayment']) {
      assert.ok(
        !methodBlock(purchasesSource, method).includes('@UseInterceptors(IdempotencyInterceptor)'),
        `${method} must keep its single service-level reservation point`,
      );
    }

    console.log('idempotency-required-key.spec: all cases passed');
  } finally {
    await db.destroy();
    await pg.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

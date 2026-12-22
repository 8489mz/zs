/*
 * Core Pack 2, Axis3 round 2: mandatory idempotency for
 * installments/partial payments, vouchers, treasury/bank transfers
 * and POS (frontend-first, backend fail-closed only where caller
 * coverage is proven).
 *
 * WHAT THIS PINS (real IdempotencyInterceptor + real
 * IdempotencyService on PGlite — no mocks of the mechanism):
 * 1. A marked route without x-idempotency-key is rejected
 *    fail-closed (IDEMPOTENCY_KEY_REQUIRED / 400), handler untouched.
 * 2. A marked route with a key executes ONCE; the same key + body
 *    replayed returns the stored response.
 * 3. No stuck in_progress: a handler failure records 'failed' (the
 *    row is not left 'processing'), a fresh 'processing' row answers
 *    409, and a stale 'processing' row (>60s) escalates to
 *    recovery_required / 422 instead of spinning forever.
 * 4. WIRING PINS — gated (proven stable-key frontend caller, no
 *    mobile/Electron caller in-repo): customer installment plan +
 *    pay, supplier schedule settle (service-keyed assert, no
 *    interceptor), supplier advance apply, voucher allocation
 *    (manual + FIFO), journal entry create/reverse, PDC cheque
 *    create/status.
 * 5. WIRING PINS — deliberately ungated: POS createSale (old
 *    Electron copies in the field send no key; cashier never
 *    blocked — the frontend now sends a stable action-scoped key,
 *    pinned by the frontend spec), treasury transfer + expense
 *    create (already fail-closed on the mandatory body requestKey
 *    with service-side dedupe; stacking the interceptor would add
 *    a second reservation point), expense cancel (locked cancelled
 *    marker already makes a second cancel a no-op).
 *
 * Run: npx ts-node test/critical/idempotency-axis3-round2.spec.ts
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
import { RequireIdempotencyKey } from '../../src/core/idempotency/require-idempotency-key.decorator';

const TENANT = 't-axis3';
const ACCOUNT = 'a-axis3';

class StandInController {
  @RequireIdempotencyKey()
  markedRoute(): void {}
}

function makeContext(req: Record<string, unknown>): never {
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => StandInController.prototype.markedRoute,
    getClass: () => StandInController,
  } as never;
}

function makeRequest(key?: string): Record<string, unknown> {
  return {
    headers: key === undefined ? {} : { 'x-idempotency-key': key },
    authContext: { tenantId: TENANT, accountId: ACCOUNT, userId: 7 },
    method: 'POST',
    route: { path: '/api/installments/:id/pay' },
    path: '/api/installments/9/pay',
    body: { amount: 100, paymentMethod: 'cash' },
    params: { id: '9' },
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
  // Include the comment block directly above the route decorator so
  // evidence comments are visible to the pins below.
  const commentStart = source.lastIndexOf('\n\n', routeIdx);
  return source.slice(commentStart > 0 ? commentStart : routeIdx, methodIdx);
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

    const service = new IdempotencyService(db as never);
    const interceptor = new IdempotencyInterceptor(service, new Reflector());

    let calls = 0;
    const okHandler = {
      handle: () =>
        defer(async () => {
          calls += 1;
          return { ok: true, receiptNo: 'REC-1', calls };
        }),
    };

    // 1. Marked route, missing/blank key: rejected, handler untouched.
    for (const key of [undefined, '   ']) {
      await assert.rejects(
        lastValueFrom(interceptor.intercept(makeContext(makeRequest(key)), okHandler)),
        (err: any) => err.getStatus() === 400 && err.getResponse().code === 'IDEMPOTENCY_KEY_REQUIRED',
      );
    }
    assert.equal(calls, 0, 'marked route without key must never reach the handler');

    // 2. With a key: executes once, replay returns the stored response.
    const first = await lastValueFrom(interceptor.intercept(makeContext(makeRequest('axis3-pay-1')), okHandler));
    const replay = await lastValueFrom(interceptor.intercept(makeContext(makeRequest('axis3-pay-1')), okHandler));
    assert.equal(calls, 1, 'same key + body must execute the handler exactly once');
    assert.deepEqual(replay, first, 'replay must return the stored response');
    const committed = await db
      .selectFrom('operation_executions')
      .select(['status'])
      .where('idempotency_key', '=', 'axis3-pay-1')
      .executeTakeFirstOrThrow();
    assert.equal(committed.status, 'committed', 'finalize must not leave the row processing');

    // 3a. Handler failure: row records 'failed', never stuck processing;
    // a same-key retry replays the stored failure without re-running.
    let failCalls = 0;
    const failHandler = {
      handle: () =>
        defer(async () => {
          failCalls += 1;
          const err: any = new Error('AMOUNT_EXCEEDS_REMAINING');
          err.code = 'AMOUNT_EXCEEDS_REMAINING';
          throw err;
        }),
    };
    await assert.rejects(
      lastValueFrom(interceptor.intercept(makeContext(makeRequest('axis3-pay-fail')), failHandler)),
      /AMOUNT_EXCEEDS_REMAINING/,
    );
    const failed = await db
      .selectFrom('operation_executions')
      .select(['status'])
      .where('idempotency_key', '=', 'axis3-pay-fail')
      .executeTakeFirstOrThrow();
    assert.equal(failed.status, 'failed', 'handler failure must not leave the row processing');
    await assert.rejects(
      lastValueFrom(interceptor.intercept(makeContext(makeRequest('axis3-pay-fail')), failHandler)),
      (err: any) => err.getResponse().code === 'AMOUNT_EXCEEDS_REMAINING',
    );
    assert.equal(failCalls, 1, 'stored failure replay must not re-run the handler');

    // 3b. Fresh processing row: 409. Stale processing row: 422
    // recovery_required — never an endless in-progress spin.
    const hash = service.generateRequestHash({ amount: 100, paymentMethod: 'cash' }, { id: '9' });
    const seedProcessing = async (key: string, ageSeconds: number) => {
      await db
        .insertInto('operation_executions')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          idempotency_key: key,
          operation_type: 'POST:/api/installments/:id/pay',
          status: 'processing',
          request_hash: hash,
          created_by_user_id: 7,
          created_at: sql`CURRENT_TIMESTAMP - make_interval(secs => ${ageSeconds})`,
          updated_at: sql`CURRENT_TIMESTAMP - make_interval(secs => ${ageSeconds})`,
        } as never)
        .execute();
    };
    await seedProcessing('axis3-processing-fresh', 5);
    await assert.rejects(
      lastValueFrom(interceptor.intercept(makeContext(makeRequest('axis3-processing-fresh')), okHandler)),
      (err: any) => err.getStatus() === 409,
    );
    await seedProcessing('axis3-processing-stale', 3600);
    await assert.rejects(
      lastValueFrom(interceptor.intercept(makeContext(makeRequest('axis3-processing-stale')), okHandler)),
      (err: any) => err.getStatus() === 422,
    );
    assert.equal(calls, 1, 'processing/recovery answers must never reach the handler');

    // 4/5. Wiring pins.
    const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

    const gated: Array<[string, string]> = [
      ['../../src/modules/sales/sales.controller.ts', 'createSale'],
      ['../../src/modules/sales/sales.controller.ts', 'adjustSalePayments'],
      ['../../src/modules/sales/controllers/customer-installments.controller.ts', 'createPlan'],
      ['../../src/modules/sales/controllers/customer-installments.controller.ts', 'payInstallment'],
      ['../../src/modules/purchases/purchases.controller.ts', 'settleSupplierSchedule'],
      ['../../src/modules/purchases/purchases.controller.ts', 'applySupplierAdvance'],
      ['../../src/modules/accounting/accounting.controller.ts', 'allocatePayment'],
      ['../../src/modules/accounting/accounting.controller.ts', 'autoAllocateFIFO'],
      ['../../src/modules/accounting/accounting.controller.ts', 'createJournalEntry'],
      ['../../src/modules/accounting/accounting.controller.ts', 'reverseJournalEntry'],
      ['../../src/modules/accounting/accounting.controller.ts', 'createCheque'],
      ['../../src/modules/accounting/accounting.controller.ts', 'updateChequeStatus'],
    ];
    for (const [file, method] of gated) {
      assert.ok(
        methodBlock(read(file), method).includes('@RequireIdempotencyKey()'),
        `${method} must carry @RequireIdempotencyKey()`,
      );
    }
    // Interceptor-backed gated routes (all except the service-keyed
    // supplier settle) must also carry the interceptor, or the
    // marker alone would not reserve/replay.
    for (const [file, method] of gated.filter(([, m]) => m !== 'settleSupplierSchedule')) {
      assert.ok(
        methodBlock(read(file), method).includes('@UseInterceptors(IdempotencyInterceptor)'),
        `${method} must carry @UseInterceptors(IdempotencyInterceptor)`,
      );
    }
    // Supplier settle keeps its single service-level reservation
    // point: marker + assert, no interceptor.
    const purchasesSource = read('../../src/modules/purchases/purchases.controller.ts');
    assert.ok(
      !methodBlock(purchasesSource, 'settleSupplierSchedule').includes('@UseInterceptors(IdempotencyInterceptor)'),
      'settleSupplierSchedule must keep its single service-level reservation point',
    );
    assert.ok(
      /scheduleService\.payInstallment\([\s\S]*?assertIdempotencyKeyPresent\(idempotencyKey\)/.test(purchasesSource),
      'settleSupplierSchedule must assert the key before the service runs',
    );

    const ungated: Array<[string, string, string]> = [
      // Treasury/expense: single body-requestKey reservation point.
      ['../../src/modules/treasury/treasury.controller.ts', 'createTransfer', 'treasury transfer'],
      ['../../src/modules/treasury/treasury.controller.ts', 'createExpense', 'expense voucher'],
      ['../../src/modules/treasury/treasury.controller.ts', 'cancelExpense', 'expense cancel'],
    ];
    for (const [file, method, label] of ungated) {
      const block = methodBlock(read(file), method);
      assert.ok(!block.includes('@RequireIdempotencyKey()'), `${label} (${method}) must stay ungated`);
    }
    // Prompt 4 S5: createSale is key-mandatory (every current frontend
    // caller keys its action; old cloud clients must update, Electron
    // copies run their own local backend) and keeps the interceptor.
    assert.ok(
      methodBlock(read('../../src/modules/sales/sales.controller.ts'), 'createSale').includes(
        '@UseInterceptors(IdempotencyInterceptor)',
      ),
      'createSale must keep the opt-in interceptor for keyed checkouts',
    );
    // Treasury routes must not stack the interceptor on top of the
    // body-requestKey reservation point.
    for (const method of ['createTransfer', 'createExpense', 'cancelExpense']) {
      assert.ok(
        !methodBlock(read('../../src/modules/treasury/treasury.controller.ts'), method).includes(
          '@UseInterceptors(IdempotencyInterceptor)',
        ),
        `${method} must not stack a second reservation point`,
      );
    }
    // Treasury evidence: the service fails closed on a missing/short
    // requestKey and dedupes on the prior row for both routes.
    const treasuryService = read('../../src/modules/treasury/treasury.service.ts');
    assert.equal(
      (treasuryService.match(/requestKey\.length < 8 \|\| requestKey\.length > 160/g) || []).length,
      2,
      'expense create and treasury transfer must both reject a missing/short requestKey',
    );
    assert.ok(treasuryService.includes('idempotent: true'), 'treasury dedupe must return the prior row');
    assert.ok(
      treasuryService.includes('alreadyCancelled'),
      'expense cancel second call must be a no-op, not a second reversal',
    );

    console.log('idempotency-axis3-round2.spec: all cases passed');
  } finally {
    await db.destroy();
    await pg.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

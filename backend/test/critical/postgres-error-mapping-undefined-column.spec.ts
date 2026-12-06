import assert from 'node:assert/strict';
import { mapPostgresErrorToAppError } from '../../src/common/errors/postgres-error.mapper';
import { mapToHttpException } from '../../src/common/mappers/error.mapper';

/**
 * R10-P2-6: the rep portal showed the persistent notice
 * "يوجد عدم توافق في قاعدة البيانات. راجع تحديثات النظام." — that string is
 * the Postgres 42703 (undefined column) mapping, not a version flag. The
 * mapper used to drop the column/table name, so the failing portal query
 * could not be identified from the server log. The mapping must keep the
 * client message/code/status exactly as before, log the column/table
 * server-side, and never leak schema internals to the client in production.
 */

const MSG = 'يوجد عدم توافق في قاعدة البيانات. راجع تحديثات النظام.';

function captureConsoleError(run: () => void): unknown[][] {
  const calls: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    calls.push(args);
  };
  try {
    run();
  } finally {
    console.error = original;
  }
  return calls;
}

function run(): void {
  const originalNodeEnv = process.env.NODE_ENV;
  try {
    // 1. Non-production: mapping pinned, column/table preserved in details
    //    and in the server-side log line.
    process.env.NODE_ENV = 'test';
    let mapped: ReturnType<typeof mapPostgresErrorToAppError> | undefined;
    const logs = captureConsoleError(() => {
      mapped = mapPostgresErrorToAppError({
        code: '42703',
        column: 'van_trip_id',
        table: 'sales',
        message: 'column sales.van_trip_id does not exist',
      });
    });
    assert.ok(mapped, '42703 must map to an AppError');
    assert.equal(mapped.message, MSG);
    assert.equal(mapped.code, 'DB_UNDEFINED_COLUMN');
    assert.equal(mapped.statusCode, 500);
    assert.deepEqual(mapped.details, { pgCode: '42703', column: 'van_trip_id', table: 'sales' });
    assert.equal(logs.length, 1, 'exactly one server-side log line');
    assert.equal(logs[0][0], '[DB_UNDEFINED_COLUMN]');
    const logged = logs[0][1] as Record<string, unknown>;
    assert.equal(logged.pgCode, '42703');
    assert.equal(logged.column, 'van_trip_id');
    assert.equal(logged.table, 'sales');
    assert.equal(logged.message, 'column sales.van_trip_id does not exist');

    // 2. pg driver leaves column/table empty for 42703: parse the qualified
    //    name out of the message so the log still names the column.
    let parsed: ReturnType<typeof mapPostgresErrorToAppError> | undefined;
    captureConsoleError(() => {
      parsed = mapPostgresErrorToAppError({
        code: '42703',
        message: 'column delivery_representatives.phone does not exist',
      });
    });
    assert.ok(parsed);
    assert.deepEqual(parsed.details, {
      pgCode: '42703',
      column: 'phone',
      table: 'delivery_representatives',
    });

    // 3. Insert/update form: column "x" of relation "y" does not exist.
    let relationForm: ReturnType<typeof mapPostgresErrorToAppError> | undefined;
    captureConsoleError(() => {
      relationForm = mapPostgresErrorToAppError({
        code: '42703',
        message: 'column "gps_lat" of relation "customer_payments" does not exist',
      });
    });
    assert.ok(relationForm);
    assert.deepEqual(relationForm.details, { pgCode: '42703', column: 'gps_lat', table: 'customer_payments' });

    // 4. Production: client response is byte-for-byte the old shape — same
    //    message/code, details null, no column/table anywhere in the body —
    //    while the server log still receives the column/table.
    process.env.NODE_ENV = 'production';
    let http: ReturnType<typeof mapToHttpException> | undefined;
    const prodLogs = captureConsoleError(() => {
      http = mapToHttpException({
        code: '42703',
        column: 'van_trip_id',
        table: 'sales',
        message: 'column sales.van_trip_id does not exist',
      });
    });
    assert.ok(http);
    assert.equal(http.getStatus(), 500);
    assert.deepEqual(http.getResponse(), { message: MSG, code: 'DB_UNDEFINED_COLUMN', details: null });
    assert.ok(!JSON.stringify(http.getResponse()).includes('van_trip_id'), 'no column leak to client');
    assert.equal(prodLogs.length, 1, 'production still logs server-side');
    const prodLogged = prodLogs[0][1] as Record<string, unknown>;
    assert.equal(prodLogged.column, 'van_trip_id');
    assert.equal(prodLogged.table, 'sales');
  } finally {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  }
}

run();
process.stdout.write('postgres-error-mapping-undefined-column.spec.ts passed\n');

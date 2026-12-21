/*
 * Prompt 1 items 1+2 (C5, C14, C15, C16) — real SessionService,
 * IdempotencyService, IdempotencyController and IdempotencyInterceptor
 * on PGlite (freshPGlite clone helper).
 *
 * Pins:
 * - C5: GET-sessions list never returns the raw session id (cookie
 *   value); it returns a hashed public id + isCurrent, and revocation
 *   works by public id only (raw id revokes nothing).
 * - C14: review queue + operation status/response_payload are
 *   manager-or-owner only; unattributed rows are manager-only; a
 *   non-owner gets a specific 403, never 'not_found'.
 * - C15: fingerprint covers query + reserving user; another user
 *   reusing a key is refused specifically; a pre-fingerprint
 *   (legacy-hash) row still matches its owner's retry.
 * - C16: a transient 5xx through the real interceptor releases the
 *   reservation so the same key retries and succeeds; a deterministic
 *   4xx is still stored as a permanent failure.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { HttpException } from '@nestjs/common';
import { firstValueFrom, of, throwError } from 'rxjs';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { SessionService, sessionPublicId } from '../../src/core/auth/services/session.service';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { IdempotencyController } from '../../src/core/idempotency/idempotency.controller';
import { IdempotencyInterceptor } from '../../src/core/idempotency/idempotency.interceptor';

const TENANT = 't1';
const ACCOUNT = 'a1';
let passed = 0;
function ok(cond: unknown, msg: string): void {
  assert.ok(cond, msg);
  passed += 1;
}
function eq(actual: unknown, expected: unknown, msg: string): void {
  assert.equal(actual, expected, msg);
  passed += 1;
}

function auth(userId: number, role: string, sessionId = 'raw-current-session'): AuthContext {
  return {
    userId,
    sessionId,
    username: `user${userId}`,
    role,
    permissions: [],
    tenantId: TENANT,
    accountId: ACCOUNT,
  } as unknown as AuthContext;
}
const req = (a: AuthContext): any => ({ authContext: a });

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, user_id BIGINT NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT '', account_id TEXT NOT NULL DEFAULT '',
        expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NULL, ip_address TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE operation_executions (
        id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
        idempotency_key text NOT NULL, operation_type text NOT NULL,
        status text NOT NULL, request_hash text NOT NULL, document_id text,
        response_payload text, error_code text, created_by_user_id bigint,
        created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(),
        completed_at timestamptz,
        UNIQUE (tenant_id, account_id, idempotency_key)
      );
    `);
    const future = new Date(Date.now() + 3600_000);
    for (const [id, userId] of [
      ['raw-current-session', 1],
      ['raw-other-session', 1],
      ['raw-foreign-session', 2],
    ] as const) {
      await pg.query(`INSERT INTO sessions (id, user_id, tenant_id, account_id, expires_at) VALUES ($1,$2,$3,$4,$5)`, [
        id,
        userId,
        TENANT,
        ACCOUNT,
        future,
      ]);
    }

    // ---- C5: list exposes public ids only; revoke by public id ----
    const sessions = new SessionService(
      db as never,
      { get: () => undefined } as never,
      { log: async () => undefined } as never,
    );
    const listed = await sessions.listSessions(auth(1, 'cashier'));
    eq(listed.length, 2, 'only own sessions listed');
    ok(
      listed.every((s) => !String(s.id).startsWith('raw-')),
      'no raw session id (cookie value) in list',
    );
    const current = listed.find((s) => s.isCurrent === true);
    eq(current?.id, sessionPublicId('raw-current-session'), 'isCurrent marks caller row by public id');
    eq(listed.filter((s) => s.isCurrent).length, 1, 'exactly one current session');
    eq(await sessions.revokeSessionForUser('raw-other-session', auth(1, 'cashier')), 0, 'raw id revokes nothing');
    eq(
      await sessions.revokeSessionForUser(sessionPublicId('raw-foreign-session'), auth(1, 'cashier')),
      0,
      "another user's session cannot be revoked",
    );
    eq(
      await sessions.revokeSessionForUser(sessionPublicId('raw-other-session'), auth(1, 'cashier')),
      1,
      'revoke by public id works',
    );
    eq((await sessions.listSessions(auth(1, 'cashier'))).length, 1, 'revoked session gone');

    // ---- seed operations: owner=1, owner=2, unattributed ----
    const idem = new IdempotencyService(db as never);
    const controller = new IdempotencyController(db as never, idem);
    const stale = new Date(Date.now() - 5 * 60_000);
    const seedOp = async (key: string, owner: number | null, status = 'recovery_required') => {
      await db
        .insertInto('operation_executions')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          idempotency_key: key,
          operation_type: 'POST:/api/sales',
          status,
          request_hash: 'h',
          response_payload: JSON.stringify({ id: 99, secret: key }),
          error_code: 'E1',
          created_by_user_id: owner,
          updated_at: stale,
        } as never)
        .execute();
    };
    await seedOp('op-owner1', 1);
    await seedOp('op-owner2', 2);
    await seedOp('op-unattributed', null);

    // ---- C14: review queue scoping ----
    const cashierQueue = await controller.listReviewQueue(undefined, req(auth(1, 'cashier')));
    assert.deepEqual(
      cashierQueue.items.map((i) => i.idempotencyKey),
      ['op-owner1'],
      'cashier review queue holds only own operations',
    );
    passed += 1;
    const managerQueue = await controller.listReviewQueue(undefined, req(auth(9, 'manager')));
    eq(managerQueue.items.length, 3, 'manager review queue holds all operations');
    const adminQueue = await controller.listReviewQueue(undefined, req(auth(9, 'admin')));
    eq(adminQueue.items.length, 3, 'tenant admin (= super_admin) review queue holds all');

    // ---- C14: status + payload owner/manager only ----
    const own = await controller.getOperationStatus('POST:/api/sales', 'op-owner1', req(auth(1, 'cashier')));
    eq((own as any).response?.id, 99, 'owner reads own status payload');
    for (const [key, who, label] of [
      ['op-owner2', auth(1, 'cashier'), "another user's operation"],
      ['op-unattributed', auth(1, 'cashier'), 'unattributed operation'],
    ] as const) {
      let caught: unknown;
      try {
        await controller.getOperationStatus('POST:/api/sales', key, req(who));
      } catch (err) {
        caught = err;
      }
      ok(caught instanceof HttpException, `${label}: specific HttpException, not not_found`);
      eq((caught as HttpException).getStatus(), 403, `${label}: 403`);
      eq(
        ((caught as HttpException).getResponse() as any).code,
        'IDEMPOTENCY_OPERATION_NOT_OWNER',
        `${label}: specific code`,
      );
    }
    const mgr = await controller.getOperationStatus('POST:/api/sales', 'op-unattributed', req(auth(9, 'manager')));
    eq((mgr as any).response?.id, 99, 'manager reads unattributed status payload');

    // ---- C15: fingerprint covers query + user; owner scope; legacy ----
    const base = idem.generateRequestHash({ amount: 10 }, { id: '1' }, { query: { branch: 'a' }, userId: 1 });
    ok(
      base !== idem.generateRequestHash({ amount: 10 }, { id: '1' }, { query: { branch: 'b' }, userId: 1 }),
      'different query -> different fingerprint',
    );
    ok(
      base !== idem.generateRequestHash({ amount: 10 }, { id: '1' }, { query: { branch: 'a' }, userId: 2 }),
      'different user -> different fingerprint',
    );
    eq(
      idem.generateRequestHash({ amount: 10 }, { id: '1' }),
      idem.generateRequestHash({ amount: 10 }, { id: '1' }),
      'legacy body+params hash unchanged without scope',
    );

    const reservation = {
      tenantId: TENANT,
      accountId: ACCOUNT,
      idempotencyKey: 'op-fingerprint',
      operationType: 'POST:/api/sales',
      requestHash: base,
      legacyRequestHash: idem.generateRequestHash({ amount: 10 }, { id: '1' }),
      createdByUserId: 1,
    };
    eq(await idem.reserveOperation(reservation), null, 'first reservation succeeds');
    await idem.finalizeIfStillProcessing(reservation, { id: 7 });
    const replay = await idem.reserveOperation(reservation);
    eq(replay?.status, 'committed', 'owner retry replays committed result');
    let ownerErr: any;
    try {
      await idem.reserveOperation({ ...reservation, createdByUserId: 2 });
    } catch (err) {
      ownerErr = err;
    }
    eq(ownerErr?.code, 'IDEMPOTENCY_KEY_OWNED_BY_ANOTHER_USER', 'cross-user key reuse refused specifically');
    eq(ownerErr?.statusCode, 403, 'cross-user key reuse is 403');

    // Legacy row (reserved pre-fingerprint) still matches owner retry.
    await db
      .insertInto('operation_executions')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        idempotency_key: 'op-legacy',
        operation_type: 'POST:/api/sales',
        status: 'committed',
        request_hash: reservation.legacyRequestHash,
        response_payload: JSON.stringify({ id: 8 }),
        created_by_user_id: 1,
      } as never)
      .execute();
    const legacyReplay = await idem.reserveOperation({ ...reservation, idempotencyKey: 'op-legacy' });
    eq(legacyReplay?.status, 'committed', 'legacy-hash row replays for its owner across deploy');

    // ---- C16: transient 5xx releases; retry succeeds; 4xx stored ----
    const interceptor = new IdempotencyInterceptor(idem);
    const ctx = (key: string): any => ({
      switchToHttp: () => ({
        getRequest: () => ({
          headers: { 'x-idempotency-key': key },
          authContext: auth(1, 'cashier'),
          method: 'POST',
          route: { path: '/api/sales' },
          path: '/api/sales',
          body: { amount: 10 },
          params: {},
          query: { branch: 'a' },
        }),
      }),
    });
    let firstErr: any;
    try {
      await firstValueFrom(
        interceptor.intercept(ctx('op-transient'), {
          handle: () => throwError(() => new HttpException('boom', 503)),
        } as never),
      );
    } catch (err) {
      firstErr = err;
    }
    eq(firstErr?.getStatus?.(), 503, 'original 503 surfaces to caller');
    const afterTransient = await db
      .selectFrom('operation_executions')
      .selectAll()
      .where('idempotency_key', '=', 'op-transient')
      .executeTakeFirst();
    eq(afterTransient, undefined, 'transient 5xx leaves no permanent failed row');
    const retried = await firstValueFrom(
      interceptor.intercept(ctx('op-transient'), { handle: () => of({ id: 11 }) } as never),
    );
    eq((retried as any).id, 11, 'same key retries successfully after transient 5xx');

    let refusalErr: any;
    try {
      await firstValueFrom(
        interceptor.intercept(ctx('op-refused'), {
          handle: () => throwError(() => new HttpException({ message: 'no stock', code: 'NO_STOCK' }, 400)),
        } as never),
      );
    } catch (err) {
      refusalErr = err;
    }
    eq(refusalErr?.getStatus?.(), 400, 'original 400 surfaces to caller');
    const refusedRow = await db
      .selectFrom('operation_executions')
      .selectAll()
      .where('idempotency_key', '=', 'op-refused')
      .executeTakeFirst();
    eq(refusedRow?.status, 'failed', 'deterministic 4xx still stored as permanent failure');

    // ---- C6/C8: unknown tenant status / nonexistent tenant refused;
    // mustChangePassword reaches AuthContext for the guard ----
    await pg.exec(`
      ALTER TABLE sessions ADD COLUMN impersonated_by TEXT NULL;
      CREATE TABLE users (
        id BIGINT PRIMARY KEY, username TEXT, role TEXT, permissions_json TEXT,
        is_active BOOLEAN DEFAULT TRUE, locked_until TIMESTAMPTZ NULL,
        must_change_password BOOLEAN DEFAULT FALSE,
        tenant_id TEXT, account_id TEXT
      );
      CREATE TABLE tenants (
        id TEXT PRIMARY KEY, slug TEXT, status TEXT, trial_ends_at TIMESTAMPTZ,
        plan_id TEXT, extra_features TEXT, activity_type TEXT
      );
    `);
    await pg.query(
      `INSERT INTO users (id, username, role, permissions_json, must_change_password, tenant_id, account_id) VALUES (1,'u1','cashier','[]',TRUE,$1,$2)`,
      [TENANT, ACCOUNT],
    );
    await pg.query(
      `INSERT INTO tenants (id, slug, status, trial_ends_at) VALUES ($1,'t1','mystery-state', NOW() + INTERVAL '1 day')`,
      [TENANT],
    );
    const freshSessions = () =>
      new SessionService(db as never, { get: () => undefined } as never, { log: async () => undefined } as never);
    eq(
      await freshSessions().resolveAuthContext('raw-current-session'),
      null,
      'unknown tenant status refused fail-closed',
    );
    await pg.query(`UPDATE tenants SET status='trial' WHERE id=$1`, [TENANT]);
    const resolved = await freshSessions().resolveAuthContext('raw-current-session');
    eq(resolved?.mustChangePassword, true, 'mustChangePassword populated on AuthContext');
    await pg.query(
      `INSERT INTO users (id, username, role, permissions_json, tenant_id, account_id) VALUES (3,'u3','cashier','[]','ghost-tenant',$1)`,
      [ACCOUNT],
    );
    await pg.query(
      `INSERT INTO sessions (id, user_id, tenant_id, account_id, expires_at) VALUES ('raw-ghost-session',3,'ghost-tenant',$1,$2)`,
      [ACCOUNT, future],
    );
    eq(await freshSessions().resolveAuthContext('raw-ghost-session'), null, 'nonexistent tenant refused fail-closed');
    eq((sessions as any).dismissPasswordChange, undefined, 'no dismiss-without-change service method');

    console.log(`prompt1-sessions-idempotency: ${passed} assertions passed`);
  } finally {
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

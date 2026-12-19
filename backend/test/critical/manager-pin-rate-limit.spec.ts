/*
 * Core Pack 3 Axis 2: authorizeManagerSecret brute-force bound.
 * 5 wrong secrets per tenantId:userId inside 15 minutes lock the
 * manager-secret path for 15 minutes (even the correct PIN is then
 * refused), the 3rd failure writes one MANAGER_SECRET_REPEATED_FAILURE
 * audit row, a success resets the count, a secret shorter than the
 * admin password minimum never triggers per-admin bcrypt compares,
 * and bcrypt admin compares are capped per attempt with the acting
 * admin compared first. Drives the real authorizeManagerSecret over
 * PGlite; each case uses its own tenant/user so the in-memory limiter
 * keys never bleed between cases. Removing the limiter, the audit,
 * the short-input guard, or the compare cap fails this spec.
 * Cashier daily workflow is untouched: only this approval path locks.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import {
  authorizeManagerSecret,
  MANAGER_SECRET_FAILURE_EVENT_CODE,
  MANAGER_SECRET_MAX_BCRYPT_COMPARISONS,
  MANAGER_SECRET_MAX_FAILURES,
} from '../../src/common/utils/manager-approval';
import { genSalt, hash as bcryptHash } from 'bcryptjs';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

let checks = 0;
function ok(cond: unknown, msg: string): void {
  checks += 1;
  assert.ok(cond, msg);
}
function eq(actual: unknown, expected: unknown, msg: string): void {
  checks += 1;
  assert.equal(actual, expected, msg);
}

function actor(tenantId: string, userId: number): AuthContext {
  return {
    userId,
    sessionId: `s-${tenantId}-${userId}`,
    username: `user-${userId}`,
    role: 'cashier',
    permissions: [],
    tenantId,
    accountId: `${tenantId}:main`,
  } as unknown as AuthContext;
}

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (key text, value text, tenant_id text, account_id text, PRIMARY KEY (tenant_id, key));
    CREATE TABLE users (id bigserial PRIMARY KEY, username text, role text, password_hash text, password_salt text, is_active boolean DEFAULT true, tenant_id text);
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text);
  `);
  return { pg, db };
}

async function seedPin(db: Kysely<Database>, tenantId: string, pin: string): Promise<void> {
  await (db as any)
    .insertInto('settings')
    .values({
      key: 'managerPin',
      value: JSON.stringify(await bcryptHash(pin, 4)),
      tenant_id: tenantId,
      account_id: `${tenantId}:main`,
    })
    .execute();
}

async function seedAdmin(
  db: Kysely<Database>,
  tenantId: string,
  username: string,
  hash: string,
  salt: string,
): Promise<number> {
  const row = await (db as any)
    .insertInto('users')
    .values({ username, role: 'admin', password_hash: hash, password_salt: salt, is_active: true, tenant_id: tenantId })
    .returning('id')
    .executeTakeFirst();
  return Number(row.id);
}

/**
 * Low-cost bcrypt record for admin rows: verifyPassword accepts any
 * bcrypt hash, and 10-round compares inside one authorize call leave
 * PGlite idle long enough for the clone watchdog to close it on a
 * slow machine. The compare-count behaviour under test is identical.
 */
async function cheapPasswordRecord(password: string): Promise<{ hash: string; salt: string }> {
  return { hash: await bcryptHash(password, await genSalt(4)), salt: '' };
}

async function auditCount(db: Kysely<Database>, tenantId: string): Promise<number> {
  const rows = await (db as any)
    .selectFrom('audit_logs')
    .select(['id', 'event_code', 'details'])
    .where('tenant_id', '=', tenantId)
    .execute();
  for (const row of rows) {
    eq(row.event_code, MANAGER_SECRET_FAILURE_EVENT_CODE, 'audit row carries the stable event code');
    ok(!String(row.details).includes('9999'), 'audit details never contain the guessed secret');
  }
  return rows.length;
}

async function expectCode(promise: Promise<unknown>, code: string, msg: string): Promise<void> {
  checks += 1;
  try {
    await promise;
  } catch (error) {
    assert.equal((error as any)?.code, code, `${msg}: expected ${code}, got ${(error as any)?.code}`);
    return;
  }
  assert.fail(`${msg}: expected ${code}, but the call succeeded`);
}

async function main(): Promise<void> {
  eq(MANAGER_SECRET_MAX_FAILURES, 5, 'lockout threshold is 5 failures');
  ok(MANAGER_SECRET_MAX_BCRYPT_COMPARISONS > 0, 'bcrypt compare cap is set');

  const { pg, db } = await makeDb();
  try {
    // (a) Lockout at 5, audit exactly at the 3rd failure, per-user key.
    {
      const tenant = 'lock-tenant';
      await seedPin(db, tenant, '1234');
      const who = actor(tenant, 1);
      await expectCode(authorizeManagerSecret(db, who, '9999'), 'MANAGER_AUTH_INVALID', 'wrong 1');
      await expectCode(authorizeManagerSecret(db, who, '9999'), 'MANAGER_AUTH_INVALID', 'wrong 2');
      eq(await auditCount(db, tenant), 0, 'no audit before the 3rd failure');
      await expectCode(authorizeManagerSecret(db, who, '9999'), 'MANAGER_AUTH_INVALID', 'wrong 3');
      eq(await auditCount(db, tenant), 1, 'audit event written at the 3rd failure');
      await expectCode(authorizeManagerSecret(db, who, '9999'), 'MANAGER_AUTH_INVALID', 'wrong 4');
      await expectCode(authorizeManagerSecret(db, who, '9999'), 'MANAGER_AUTH_INVALID', 'wrong 5');
      eq(await auditCount(db, tenant), 1, 'audit written once, not per failure');
      // Locked: even the correct PIN is refused with 429.
      let status = 0;
      try {
        await authorizeManagerSecret(db, who, '1234');
      } catch (error) {
        status = Number((error as any)?.status ?? (error as any)?.statusCode ?? 0);
        eq((error as any)?.code, 'MANAGER_AUTH_RATE_LIMITED', 'locked attempt code');
      }
      eq(status, 429, 'locked attempt is HTTP 429');
      // A different user in the same tenant is not locked (tenantId:userId key).
      const other = await authorizeManagerSecret(db, actor(tenant, 2), '1234');
      eq(other.mode, 'pin', 'another user can still authorize with the correct PIN');
    }

    // (b) A success resets the failure count.
    {
      const tenant = 'reset-tenant';
      await seedPin(db, tenant, '4321');
      const who = actor(tenant, 7);
      for (let i = 0; i < 4; i += 1) {
        await expectCode(authorizeManagerSecret(db, who, '0000'), 'MANAGER_AUTH_INVALID', `pre-success wrong ${i + 1}`);
      }
      eq((await authorizeManagerSecret(db, who, '4321')).mode, 'pin', 'correct PIN before lockout succeeds');
      for (let i = 0; i < 4; i += 1) {
        await expectCode(
          authorizeManagerSecret(db, who, '0000'),
          'MANAGER_AUTH_INVALID',
          `post-success wrong ${i + 1}`,
        );
      }
      eq((await authorizeManagerSecret(db, who, '4321')).mode, 'pin', 'count was reset by the success: not locked');
    }

    // (c) Short input never runs per-admin compares: an admin whose
    // (legacy, below-policy) password is 5 chars does NOT match a
    // 5-char secret, because short secrets only ever check the PIN.
    {
      const tenant = 'short-tenant';
      const record = await cheapPasswordRecord('12345');
      await seedAdmin(db, tenant, 'legacy-admin', record.hash, record.salt ?? '');
      await expectCode(
        authorizeManagerSecret(db, actor(tenant, 11), '12345'),
        'MANAGER_AUTH_INVALID',
        'short secret must not compare against admin passwords',
      );
    }

    // (d) Bcrypt compare cap + acting admin first: with more admins than
    // the cap, the matching admin beyond the cap is not reached for a
    // non-admin actor, but succeeds when that admin is the actor.
    {
      const tenant = 'cap-tenant';
      const otherRecord = await cheapPasswordRecord('someone-elses-password');
      const targetRecord = await cheapPasswordRecord('the-manager-password');
      const total = MANAGER_SECRET_MAX_BCRYPT_COMPARISONS + 2;
      let targetId = 0;
      for (let i = 0; i < total; i += 1) {
        const isTarget = i === total - 1;
        const id = await seedAdmin(
          db,
          tenant,
          `admin-${i + 1}`,
          isTarget ? targetRecord.hash : otherRecord.hash,
          (isTarget ? targetRecord.salt : otherRecord.salt) ?? '',
        );
        if (isTarget) targetId = id;
      }
      await expectCode(
        authorizeManagerSecret(db, actor(tenant, 999), 'the-manager-password'),
        'MANAGER_AUTH_INVALID',
        'matching admin beyond the bcrypt cap is not compared',
      );
      const asActor = await authorizeManagerSecret(db, actor(tenant, targetId), 'the-manager-password');
      eq(asActor.mode, 'account', 'acting admin is compared first, inside the cap');
      eq(asActor.authorizedById, targetId, 'authorized by the acting admin');
    }
  } finally {
    await pg.close();
  }
  console.log(`manager-pin-rate-limit.spec: ${checks} checks passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

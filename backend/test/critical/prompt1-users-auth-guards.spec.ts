/*
Prompt 1 items 4+6: peer rank guard on role change / permission
downgrade (single + bulk sync), disable (delete) and unlock; last
active manager protection; non-manager user list strips username/phone;
update-profile requires current password on username/phone change;
empty @RequirePermissions() fail-closed; Admin/Accounting guard
platform bound; must_change_password enforcement in SessionAuthGuard;
MFA disable/recovery-regeneration consume last_used_step (no replay).
Drives real UsersService/MfaService/guards on PGlite.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { UsersService } from '../../src/modules/users/users.service';
import { MfaService } from '../../src/modules/sessions/mfa.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { PermissionsGuard } from '../../src/core/auth/guards/permissions.guard';
import { AdminRoleGuard } from '../../src/core/auth/guards/admin-role.guard';
import { AccountingAccessGuard } from '../../src/core/auth/guards/accounting-access.guard';
import { SessionAuthGuard } from '../../src/core/auth/guards/session-auth.guard';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';
import { encryptMfaSecret, hashRecoveryCode } from '../../src/core/auth/utils/mfa-secret-cipher';
import { generateTotpCode, generateTotpSecret } from '../../src/core/auth/utils/totp';

const TENANT = 't-p1';
const ACCOUNT = 'a-p1';
process.env.MFA_ENCRYPTION_KEY = 'prompt1-spec-mfa-key-0123456789';

function actor(userId: number, tenantId: string, role: string, permissions: string[]): AuthContext {
  return {
    userId,
    sessionId: 'sess-spec',
    username: `actor-${userId}`,
    role,
    permissions,
    tenantId,
    accountId: ACCOUNT,
  } as AuthContext;
}
function ctxFor(auth: unknown, meta: Record<string, unknown> = {}, req: Record<string, unknown> = {}): any {
  const request = { authContext: auth, url: '/api/x', method: 'GET', headers: {}, ...req };
  return {
    getHandler: () => function handler() {},
    getClass: () => class Ctrl {},
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({}) }),
    __meta: meta,
  };
}

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const anyDb = db as any;
  try {
    await pg.exec(`
      CREATE TABLE users (id bigserial PRIMARY KEY, username text NOT NULL, phone text, password_hash text NOT NULL DEFAULT '', password_salt text NOT NULL DEFAULT '', role text NOT NULL, is_active boolean NOT NULL DEFAULT true, permissions_json text NOT NULL DEFAULT '[]', default_branch_id bigint, display_name text NOT NULL DEFAULT '', must_change_password boolean NOT NULL DEFAULT false, failed_login_count int NOT NULL DEFAULT 0, locked_until timestamptz, last_login_at timestamptz, tenant_id text NOT NULL, account_id text NOT NULL, created_at timestamptz DEFAULT NOW());
      CREATE TABLE sessions (id text PRIMARY KEY, user_id bigint, tenant_id text);
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint, account_id text);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text);
      CREATE TABLE user_mfa (user_id bigint, tenant_id text, secret_encrypted text, recovery_codes jsonb, confirmed_at timestamptz, last_used_step bigint NOT NULL DEFAULT 0, updated_at timestamptz DEFAULT NOW(), PRIMARY KEY (user_id, tenant_id));
    `);
    const auditStub = { log: async () => undefined };
    const service = new UsersService(db, new TransactionHelper(), auditStub as never);
    (service as any).getPlanLimitForTenant = async () => ({
      maxUsers: null,
      isUnlimited: true,
      isLimitReached: false,
      activeUsersCount: 0,
      planName: 'spec',
      planCode: null,
    });

    const pw = await createPasswordRecord('Curr3nt!Pass9');
    async function seed(
      id: number,
      tenant: string,
      username: string,
      role: string,
      perms: string[],
      active = true,
    ): Promise<void> {
      await anyDb
        .insertInto('users')
        .values({
          id,
          username,
          phone: `010000001${String(id).padStart(2, '0')}`,
          password_hash: pw.hash,
          password_salt: pw.salt,
          role,
          is_active: active,
          permissions_json: JSON.stringify(perms),
          display_name: username,
          tenant_id: tenant,
          account_id: ACCOUNT,
        })
        .execute();
    }
    const read = (id: number) => anyDb.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    const payload = (
      username: string,
      role: string,
      permissions: string[],
      extra: Record<string, unknown> = {},
    ): any => ({ username, phone: '01000000102', role, name: username, permissions, isActive: true, ...extra });

    await seed(1, TENANT, 'admin-one', 'admin', ['canManageUsers', 'sales']);
    await seed(2, TENANT, 'admin-two', 'admin', ['canManageUsers', 'sales']);
    await seed(3, TENANT, 'clerk', 'cashier', ['sales']);
    const admin = actor(1, TENANT, 'admin', ['canManageUsers', 'sales']);

    // Peer role change + permission downgrade refused (single).
    await assert.rejects(
      () => service.updateUser(2, payload('admin-two', 'cashier', ['sales']), admin),
      /ROLE_CHANGE_TARGET_RANK_FORBIDDEN/,
    );
    await assert.rejects(
      () => service.updateUser(2, payload('admin-two', 'admin', ['canManageUsers']), admin),
      /PERMISSION_DOWNGRADE_TARGET_RANK_FORBIDDEN/,
    );
    assert.equal((await read(2)).role, 'admin');
    // Bulk sync peer demotion refused and rolled back.
    await assert.rejects(
      () => service.syncUsers([{ id: 2, ...payload('admin-two', 'cashier', ['sales']) } as any], admin),
      /ROLE_CHANGE_TARGET_RANK_FORBIDDEN/,
    );
    assert.equal((await read(2)).role, 'admin');
    // Downgrading a cashier (below rank) still works.
    const down = await service.updateUser(3, payload('clerk', 'cashier', [], { phone: '01000000103' }), admin);
    assert.equal((down as any).ok, true);

    // Unlock: peer refused, cashier allowed. Delete(disable): peer refused.
    await assert.rejects(() => service.unlockUser(2, admin), /UNLOCK_TARGET_RANK_FORBIDDEN/);
    assert.equal(((await service.unlockUser(3, admin)) as any).ok, true);
    await assert.rejects(() => service.deleteUser(2, 'Curr3nt!Pass9', admin), /STATUS_CHANGE_TARGET_RANK_FORBIDDEN/);
    assert.equal((await read(2)).is_active, true);

    // Last active manager: sole admin of t-solo cannot disable self.
    await seed(10, 't-solo', 'solo-admin', 'admin', ['canManageUsers']);
    const solo = actor(10, 't-solo', 'admin', ['canManageUsers']);
    await assert.rejects(
      () =>
        service.updateUser(
          10,
          payload('solo-admin', 'admin', ['canManageUsers'], { isActive: false, phone: '01000000110' }),
          solo,
        ),
      /LAST_ACTIVE_MANAGER_PROTECTED/,
    );
    assert.equal((await read(10)).is_active, true);

    // Non-manager list: picker fields only, no username/phone.
    const cashier = actor(3, TENANT, 'cashier', ['sales']);
    const list = (await service.listUsers({}, cashier)) as any;
    assert.ok(list.users.length >= 3);
    for (const u of list.users) {
      assert.equal('phone' in u, false);
      assert.equal('username' in u, false);
      assert.ok(u.id && u.name);
    }
    const mgrList = (await service.listUsers({}, admin)) as any;
    assert.ok(mgrList.users[0].phone);

    // update-profile: username/phone change needs current password.
    await assert.rejects(
      () => service.updateProfile({ username: 'clerk-new' }, cashier),
      /CURRENT_USER_PASSWORD_REQUIRED/,
    );
    await assert.rejects(
      () => service.updateProfile({ username: 'clerk-new', currentPassword: 'wrong-password' }, cashier),
      /CURRENT_USER_PASSWORD_INVALID/,
    );
    const renamed = (await service.updateProfile(
      { username: 'clerk-new', currentPassword: 'Curr3nt!Pass9' },
      cashier,
    )) as any;
    assert.equal(renamed.user.username, 'clerk-new');
    await assert.rejects(
      () => service.updateProfile({ phone: '01099998888' }, cashier),
      /CURRENT_USER_PASSWORD_REQUIRED/,
    );
    const nameOnly = (await service.updateProfile({ name: 'Clerk Renamed' }, cashier)) as any;
    assert.equal(nameOnly.ok, true);

    // PermissionsGuard: empty marker fail-closed even for platform super_admin.
    const meta: Record<string, unknown> = {};
    const reflector = { getAllAndOverride: (key: string) => meta[key] } as any;
    const permGuard = new PermissionsGuard(
      reflector,
      {
        hasAllPermissions: (g: string[], r: string[]) => r.every((x) => g.includes(x)),
        hasAnyPermission: (g: string[], r: string[]) => r.some((x) => g.includes(x)),
      } as any,
      { hasFeature: () => true, hasFeatureForAuth: () => true } as any,
      { get: () => undefined } as any,
    );
    const superAuth = actor(99, 'zs', 'super_admin', ['*']);
    meta.required_permissions = [];
    assert.throws(() => permGuard.canActivate(ctxFor(superAuth)), /EMPTY_PERMISSION_REQUIREMENT/);
    meta.allow_authenticated = true;
    assert.equal(permGuard.canActivate(ctxFor(superAuth)), true);
    delete meta.allow_authenticated;
    meta.required_permissions = ['sales'];
    assert.equal(permGuard.canActivate(ctxFor(cashier)), true);
    assert.throws(() => permGuard.canActivate(ctxFor(actor(3, TENANT, 'cashier', []))), /Missing required permissions/);

    // Admin/Accounting guards: super_admin outside platform tenant has no bypass.
    const tenantSuper = actor(50, TENANT, 'super_admin', []);
    assert.throws(() => new AdminRoleGuard().canActivate(ctxFor(tenantSuper)), /Missing required permissions/);
    assert.equal(new AdminRoleGuard().canActivate(ctxFor(superAuth)), true);
    assert.throws(() => new AccountingAccessGuard().canActivate(ctxFor(tenantSuper)), /Missing required permissions/);
    assert.equal(new AccountingAccessGuard().canActivate(ctxFor(admin)), true);
    assert.throws(() => new AccountingAccessGuard().canActivate(ctxFor(cashier)), /Missing required permissions/);

    // must_change_password: blocked everywhere except change/me/logout.
    const mustAuth = { ...cashier, mustChangePassword: true };
    const sessionGuard = new SessionAuthGuard(
      { resolveAuthContext: async () => mustAuth } as any,
      { get: (k: string) => (k === 'app.mode' || k === 'APP_MODE' ? 'SELF_CONTAINED' : undefined) } as any,
    );
    const reqFor = (url: string, method: string) =>
      ctxFor(null, {}, { url, method, headers: { 'x-session-id': 'sess-spec' } });
    await assert.rejects(() => sessionGuard.canActivate(reqFor('/api/sales', 'POST')), /MUST_CHANGE_PASSWORD/);
    await assert.rejects(
      () => sessionGuard.canActivate(reqFor('/api/auth/dismiss-password-change', 'POST')),
      /MUST_CHANGE_PASSWORD/,
    );
    assert.equal(await sessionGuard.canActivate(reqFor('/api/auth/change-password', 'POST')), true);
    assert.equal(await sessionGuard.canActivate(reqFor('/api/v1/users/me/password', 'PUT')), true);
    assert.equal(await sessionGuard.canActivate(reqFor('/api/auth/me', 'GET')), true);

    // MFA: regeneration consumes the step; replay refused for regen and disable.
    const secret = generateTotpSecret();
    const code = generateTotpCode(secret);
    await anyDb
      .insertInto('user_mfa')
      .values({
        user_id: 3,
        tenant_id: TENANT,
        secret_encrypted: encryptMfaSecret(secret),
        recovery_codes: JSON.stringify([hashRecoveryCode('ABCD-EFGH')]),
        confirmed_at: new Date(),
        last_used_step: 0,
      })
      .execute();
    const mfa = new MfaService(db, auditStub as never);
    const regen = await mfa.regenerateRecoveryCodes(cashier, code);
    assert.ok(regen.recoveryCodes.length > 0);
    const mfaRow = await anyDb.selectFrom('user_mfa').selectAll().where('user_id', '=', 3).executeTakeFirstOrThrow();
    assert.ok(Number(mfaRow.last_used_step) > 0);
    await assert.rejects(() => mfa.regenerateRecoveryCodes(cashier, code), /MFA_CODE_INVALID/);
    await assert.rejects(() => mfa.disable(cashier, 'Curr3nt!Pass9', code), /MFA_CODE_INVALID/);

    console.log('prompt1 users/auth guards checks passed');
  } finally {
    await db.destroy();
  }
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});

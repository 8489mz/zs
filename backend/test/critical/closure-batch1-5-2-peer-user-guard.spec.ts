/*
Closure batch 1 [5-2]: a peer (actorRank <= targetRank, other user)
may not change branches/default branch, must_change_password,
isActive, role, permissions (add OR remove), username, phone or
email; a display-name-only neutral peer edit stays legal; unsent
fields are not changes (preservation in the service update).
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { assertPeerAdminActionAllowed, samePermissionSet } from '../../src/modules/users/users-rank-guard.helper';

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, role text);
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
      INSERT INTO users VALUES (1,'t1','admin'),(2,'t1','admin'),(3,'t1','cashier');
      INSERT INTO user_branches VALUES ('t1',2,10);
    `);
    const actor = { userId: 1, role: 'admin', tenantId: 't1', accountId: 'a1' } as unknown as AuthContext;
    const peer = {
      id: 2,
      role: 'admin',
      is_active: true,
      permissions_json: JSON.stringify(['sales']),
      username: 'peer',
      phone: '01000000102',
      default_branch_id: 10,
      must_change_password: false,
    };
    const ask = (payload: Record<string, unknown>, existing: Record<string, unknown> = peer) =>
      assertPeerAdminActionAllowed(db, existing as never, payload as never, actor, 't1');

    // Neutral display-name-only peer edit is legal.
    assert.equal(await ask({ name: 'Peer Renamed' }), true);
    // Unsent fields are not changes.
    assert.equal(await ask({}), true);
    // Every security/branch/identity change by a peer refuses.
    for (const [payload, code] of [
      [{ branchIds: [11] }, 'BRANCH_CHANGE_TARGET_RANK_FORBIDDEN'],
      [{ branchIds: [] }, 'BRANCH_CHANGE_TARGET_RANK_FORBIDDEN'],
      [{ defaultBranchId: 11 }, 'BRANCH_CHANGE_TARGET_RANK_FORBIDDEN'],
      [{ mustChangePassword: true }, 'MUST_CHANGE_PASSWORD_TARGET_RANK_FORBIDDEN'],
      [{ isActive: false }, 'STATUS_CHANGE_TARGET_RANK_FORBIDDEN'],
      [{ role: 'cashier' }, 'ROLE_CHANGE_TARGET_RANK_FORBIDDEN'],
      [{ permissions: ['sales', 'canManageUsers'] }, 'PERMISSION_CHANGE_TARGET_RANK_FORBIDDEN'],
      [{ permissions: [] }, 'PERMISSION_CHANGE_TARGET_RANK_FORBIDDEN'],
      [{ username: 'other' }, 'LOGIN_IDENTITY_CHANGE_TARGET_RANK_FORBIDDEN'],
      [{ phone: '01000000999' }, 'LOGIN_IDENTITY_CHANGE_TARGET_RANK_FORBIDDEN'],
      [{ email: 'peer@example.com' }, 'LOGIN_IDENTITY_CHANGE_TARGET_RANK_FORBIDDEN'],
    ] as const) {
      await assert.rejects(ask(payload), (e: any) => e.code === code && e.statusCode === 403, code);
    }
    // Same values are not changes.
    assert.equal(
      await ask({ branchIds: [10], defaultBranchId: 10, mustChangePassword: false, permissions: ['sales'] }),
      true,
    );
    // A duplicated permission must not fake a same-length match and
    // wipe a peer-or-higher admin's other permissions.
    assert.equal(samePermissionSet(['sales', 'canManageUsers'], ['sales', 'sales']), false);
    assert.equal(samePermissionSet(['sales', 'sales'], ['sales', 'canManageUsers']), false);
    assert.equal(samePermissionSet(['sales', 'canManageUsers'], ['canManageUsers', 'sales']), true);
    const twoPermissions = { ...peer, permissions_json: JSON.stringify(['sales', 'canManageUsers']) };
    await assert.rejects(
      ask({ permissions: ['sales', 'sales'] }, twoPermissions),
      (e: any) => e.code === 'PERMISSION_CHANGE_TARGET_RANK_FORBIDDEN' && e.statusCode === 403,
      'duplicate permission list on a peer target',
    );
    await assert.rejects(
      ask({ permissions: ['sales', 'sales'] }, { ...twoPermissions, role: 'super_admin' }),
      (e: any) => e.code === 'PERMISSION_CHANGE_TARGET_RANK_FORBIDDEN' && e.statusCode === 403,
      'duplicate permission list on a higher-rank target',
    );
    // Higher rank over a lower target is not peer-gated.
    assert.equal(
      await ask({ branchIds: [11], mustChangePassword: true, permissions: [] }, { ...peer, id: 3, role: 'cashier' }),
      false,
    );
    console.log('closure-batch1-5-2-peer-user-guard.spec: ok');
  } finally {
    await db.destroy();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);

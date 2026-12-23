/*
Write-off approval threshold (van critical item 3): every stock
write-off path — negative adjustment, damaged, final-issue sink,
archive zeroing, fashion size zeroing/reduction, food waste — passes
the ONE assertWriteOffApproval gate. Under the DEFAULT settings (no
shield toggle) a loss reaching writeOffAlertThreshold (500) needs a
named manager's password; below it staff keep working; the shield
toggle gates any amount; an unknowable value gates; the shared PIN
never satisfies approval; an admin actor is the approval. Removing
the gate or unwiring any caller fails this spec.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';
import { assertWriteOffApproval, writeOffUnitValue } from '../../src/common/utils/anti-theft-settings.util';

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, role text,
        password_hash text, password_salt text, is_active boolean DEFAULT true);
    `);
    const managerPassword = 'manager-pass-1';
    const record = await createPasswordRecord(managerPassword);
    await pg.query(
      `INSERT INTO users (id, tenant_id, username, role, password_hash, password_salt)
       VALUES (1, 't1', 'boss', 'admin', $1, $2), (2, 't1', 'clerk', 'cashier', '', '')`,
      [record.hash, record.salt],
    );
    // Shared manager PIN exists in t1; it must never count as approval.
    await pg.exec(`INSERT INTO settings VALUES ('t1', 'managerPin', '"1234"')`);

    const clerk = {
      userId: 2,
      username: 'clerk',
      role: 'cashier',
      tenantId: 't1',
      accountId: 'a1',
      permissions: [],
    } as unknown as AuthContext;
    const admin = { ...clerk, userId: 1, username: 'boss', role: 'admin' } as unknown as AuthContext;
    const ask = (over: Record<string, unknown> = {}) =>
      assertWriteOffApproval(db, {
        tenantId: 't1',
        auth: clerk,
        lossValue: 0,
        hasLoss: true,
        valueKnown: true,
        requiredMsg: 'required',
        requiredCode: 'WRITE_OFF_MANAGER_APPROVAL_REQUIRED',
        passwordOnlyMsg: 'password only',
        passwordOnlyCode: 'WRITE_OFF_MANAGER_PASSWORD_REQUIRED',
        ...over,
      } as never);

    // Default settings: small daily write-off flows, threshold gates.
    const small = await ask({ lossValue: 499.99 });
    assert.equal(small.required, false);
    assert.equal(small.threshold, 500);
    await assert.rejects(ask({ lossValue: 500 }), (e: any) => e.code === 'WRITE_OFF_MANAGER_APPROVAL_REQUIRED');
    await assert.rejects(ask({ lossValue: 100000 }), (e: any) => e.code === 'WRITE_OFF_MANAGER_APPROVAL_REQUIRED');
    // No loss at all never gates, even at a huge nominal value.
    assert.equal((await ask({ lossValue: 100000, hasLoss: false })).required, false);
    // Unknowable value (no cost, no retail) gates at any quantity.
    await assert.rejects(
      ask({ lossValue: 0, valueKnown: false }),
      (e: any) => e.code === 'WRITE_OFF_MANAGER_APPROVAL_REQUIRED',
    );
    // Shared PIN is not an identified approver.
    await assert.rejects(
      ask({ lossValue: 600, managerPin: '1234' }),
      (e: any) => e.code === 'WRITE_OFF_MANAGER_PASSWORD_REQUIRED',
    );
    // A named manager's password approves and identifies the approver.
    const approved = await ask({ lossValue: 600, managerPin: managerPassword });
    assert.equal(approved.required, true);
    assert.equal(approved.approvedById, 1);
    assert.equal(approved.approvedByName, 'boss');
    // Wrong password fails closed.
    await assert.rejects(
      ask({ lossValue: 600, managerPin: 'wrong-pass-1' }),
      (e: any) => e.code === 'MANAGER_AUTH_INVALID',
    );
    // An admin actor is the approval, no credential needed.
    const selfApproved = await ask({ auth: admin, lossValue: 100000 });
    assert.equal(selfApproved.required, true);
    assert.equal(selfApproved.approvedById, 1);

    // Unit value: cost wins, retail covers zero cost, else unknown.
    assert.deepEqual(writeOffUnitValue(10, 25), { unitValue: 10, valueKnown: true });
    assert.deepEqual(writeOffUnitValue(0, 25), { unitValue: 25, valueKnown: true });
    assert.deepEqual(writeOffUnitValue(0, 0), { unitValue: 0, valueKnown: false });

    // Shield on: any positive loss gates, even 1.
    await pg.exec(`INSERT INTO settings VALUES ('t1', 'antiTheftRequireManagerForWriteOff', 'true')`);
    await assert.rejects(ask({ lossValue: 1 }), (e: any) => e.code === 'WRITE_OFF_MANAGER_APPROVAL_REQUIRED');
    await pg.exec(`DELETE FROM settings WHERE tenant_id = 't1' AND key = 'antiTheftRequireManagerForWriteOff'`);

    // Tenant threshold is honoured; 0 means every positive loss gates.
    await pg.exec(`INSERT INTO settings VALUES ('t1', 'antiTheftWriteOffAlertThreshold', '50')`);
    assert.equal((await ask({ lossValue: 49 })).required, false);
    await assert.rejects(ask({ lossValue: 50 }), (e: any) => e.code === 'WRITE_OFF_MANAGER_APPROVAL_REQUIRED');
    await pg.exec(`UPDATE settings SET value = '0' WHERE tenant_id = 't1' AND key = 'antiTheftWriteOffAlertThreshold'`);
    await assert.rejects(ask({ lossValue: 0.01 }), (e: any) => e.code === 'WRITE_OFF_MANAGER_APPROVAL_REQUIRED');
    await pg.exec(`DELETE FROM settings WHERE tenant_id = 't1' AND key = 'antiTheftWriteOffAlertThreshold'`);

    // Another tenant's shield never leaks into t1 (tenant-scoped read).
    await pg.exec(`INSERT INTO settings VALUES ('t2', 'antiTheftRequireManagerForWriteOff', 'true')`);
    assert.equal((await ask({ lossValue: 10 })).required, false);

    // Wiring census: every write-off caller passes the one gate, and
    // none still gates on the shield toggle alone.
    const SRC = join(__dirname, '..', '..', 'src');
    const callers = [
      'modules/inventory/services/inventory-adjustment.service.ts',
      'modules/inventory/services/inventory-count.service.ts',
      'modules/inventory/helpers/inventory-loss-prevention.helper.ts',
      'modules/catalog/services/catalog-product-archive.service.ts',
      'modules/catalog/services/catalog-product-fashion.service.ts',
      'modules/sales/services/restaurant-food-waste.service.ts',
    ];
    for (const caller of callers) {
      const source = readFileSync(join(SRC, caller), 'utf8');
      assert.ok(source.includes('assertWriteOffApproval('), `${caller} must pass assertWriteOffApproval`);
      assert.ok(
        !source.includes('assertWriteOffAllowedForNonAdmin('),
        `${caller} must not use the amount-blind legacy check`,
      );
    }
    console.log('writeoff-approval-threshold.spec: ok');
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

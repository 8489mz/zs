/*
Closure batch 1 [I1]: bin quick-audit approval is cumulative per
(tenant, product, user) across ALL locations with NO time window:
prior unapproved variance since the last manager-approved movement
plus the current variance reaching the threshold requires approval;
zero cost and the require-manager setting also require it; a null
user fails closed; the check requires a transaction (advisory lock).
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { assertQuickAuditVarianceApproval } from '../../src/modules/inventory/helpers/quick-audit-approval.helper';

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, product_id bigint,
        location_id bigint, reference_type text, movement_type text, qty numeric, unit_cost numeric,
        created_by bigint, approved_by bigint, created_at timestamptz DEFAULT NOW());
    `);
    const cashier = { userId: 2, role: 'cashier', tenantId: 't1', accountId: 'a1' } as unknown as AuthContext;
    const admin = { userId: 1, role: 'admin', tenantId: 't1', accountId: 'a1' } as unknown as AuthContext;
    const ask = (over: Record<string, unknown> = {}) =>
      db.transaction().execute((trx) =>
        assertQuickAuditVarianceApproval(trx, {
          tenantId: 't1',
          auth: cashier,
          variance: -1,
          unitCost: 10,
          productId: 1,
          locationId: 1,
          ...over,
        } as never),
      );

    assert.equal((await ask({ variance: 0, unitCost: 0 })).approvedById, null);
    assert.equal((await ask()).priorUnapprovedValue, 0);
    await assert.rejects(ask({ unitCost: 0 }), (e: any) => e.code === 'BIN_AUDIT_MANAGER_APPROVAL_REQUIRED');
    await assert.rejects(
      ask({ auth: { ...cashier, userId: null } }),
      (e: any) => e.code === 'BIN_AUDIT_ACTOR_REQUIRED',
    );
    await assert.rejects(
      assertQuickAuditVarianceApproval(db, {
        tenantId: 't1',
        auth: cashier,
        variance: -1,
        unitCost: 10,
        productId: 1,
      } as never),
      (e: any) => e.code === 'BIN_AUDIT_TRANSACTION_REQUIRED',
    );

    // Sliced across locations and days: 200 + 290 unapproved, then 10
    // reaches the 500 threshold and gates.
    await pg.exec(`
      INSERT INTO stock_movements (tenant_id,product_id,location_id,reference_type,movement_type,qty,unit_cost,created_by,created_at)
      VALUES ('t1',1,5,'bin_audit','adjust',-20,10,2,NOW() - INTERVAL '30 days'),
             ('t1',1,6,'bin_audit','adjust',-29,10,2,NOW() - INTERVAL '2 days');
    `);
    await assert.rejects(ask(), (e: any) => e.code === 'BIN_AUDIT_MANAGER_APPROVAL_REQUIRED');
    // Accumulation is per user: the admin's own sliced audits gate
    // the admin too, and acting directly is the settling approval.
    await pg.exec(`
      INSERT INTO stock_movements (tenant_id,product_id,location_id,reference_type,movement_type,qty,unit_cost,created_by,created_at)
      VALUES ('t1',1,7,'bin_audit','adjust',-49,10,1,NOW() - INTERVAL '3 days');
    `);
    const gated = await ask({ auth: admin });
    assert.equal(gated.priorUnapprovedValue, 490);
    assert.equal(gated.approvedById, 1, 'admin approval is the settling stamp');
    // Persisting that approval settles the accumulation.
    await pg.exec(`
      INSERT INTO stock_movements (tenant_id,product_id,location_id,reference_type,movement_type,qty,unit_cost,created_by,approved_by)
      VALUES ('t1',1,1,'bin_audit','adjust',-1,10,2,1);
    `);
    assert.equal((await ask()).priorUnapprovedValue, 0);
    console.log('closure-batch1-i1-cumulative-audit-approval.spec: ok');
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

/*
Closure batch 2 [A1]: central mandatory accounting-recovery gate.
Every replay path checks the source document first: cancelled,
bounced-cheque, deleted/missing and duplicate (already-posted)
sources are rejected with a logged reason and resolved
permanently, never replayed. The payable-bounce leg is the mirror
image (it posts BECAUSE the cheque bounced). Unknown types keep
failing loudly. Gate coverage is total over the replay switch.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { AccountingRecoveryService } from '../../src/modules/accounting/services/accounting-recovery.service';
import { RECOVERY_GATE_SOURCES } from '../../src/modules/accounting/services/accounting-recovery-gate';

async function main(): Promise<void> {
  // Total coverage: every switch case in the recovery worker has a
  // gate entry (no replay path bypasses the gate).
  const recoverySource = readFileSync(
    join(__dirname, '../../src/modules/accounting/services/accounting-recovery.service.ts'),
    'utf8',
  );
  const switchCases = [...recoverySource.matchAll(/case '([a-z_]+)':/g)].map((m) => m[1]);
  assert.ok(switchCases.length >= 20, `replay switch cases found: ${switchCases.length}`);
  for (const sourceType of switchCases) {
    assert.ok(RECOVERY_GATE_SOURCES[sourceType], `gate entry missing for replay type ${sourceType}`);
  }
  assert.ok(
    recoverySource.indexOf('checkRecoveryGate(') < recoverySource.indexOf('switch (row.source_type)'),
    'gate runs before the replay switch',
  );

  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        source_type text, source_id bigint, attempts int DEFAULT 0, error_message text DEFAULT '',
        resolved_at timestamptz, last_attempt_at timestamptz DEFAULT NOW(), first_failed_at timestamptz DEFAULT NOW());
      CREATE TABLE journal_entries (id bigint PRIMARY KEY, tenant_id text, source_type text, source_id bigint,
        status text, reversed_by_entry_id bigint);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, status text, cancelled_at timestamptz);
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, status text, cancelled_at timestamptz);
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, status text, cancelled_at timestamptz);
      CREATE TABLE customer_payments (id bigint PRIMARY KEY, tenant_id text, status text, cancelled_at timestamptz);
      CREATE TABLE supplier_payments (id bigint PRIMARY KEY, tenant_id text, status text, cancelled_at timestamptz);
      CREATE TABLE supplier_payment_schedule_logs (id bigint PRIMARY KEY, tenant_id text, status text, cancelled_at timestamptz);
      CREATE TABLE accounting_cheques (id bigint PRIMARY KEY, tenant_id text, status text, cancelled_at timestamptz);
      INSERT INTO sales VALUES (1,'t1','cancelled',NOW()), (2,'t1','posted',NULL);
      INSERT INTO purchases VALUES (3,'t1','posted',NULL);
      INSERT INTO return_documents VALUES (4,'t1','cancelled',NOW());
      INSERT INTO customer_payments VALUES (5,'t1','cancelled',NOW());
      INSERT INTO supplier_payment_schedule_logs VALUES (6,'t1','cancelled',NOW());
      INSERT INTO accounting_cheques VALUES (7,'t1','bounced',NULL), (8,'t1','bounced',NULL), (9,'t1','pending',NULL);
      INSERT INTO journal_entries VALUES (100,'t1','purchase',3,'posted',NULL);
      INSERT INTO accounting_posting_failures (tenant_id,account_id,source_type,source_id) VALUES
        ('t1','a1','sale',1),
        ('t1','a1','sale',2),
        ('t1','a1','purchase',3),
        ('t1','a1','sales_return',4),
        ('t1','a1','customer_payment',5),
        ('t1','a1','supplier_payment_schedule_settlement',6),
        ('t1','a1','pdc_cheque_receive',7),
        ('t1','a1','pdc_cheque_payable_bounce',8),
        ('t1','a1','pdc_cheque_payable_bounce',9),
        ('t1','a1','supplier_payment',404),
        ('t1','a1','delivery_rep_settlement',77);
    `);
    const posted: string[] = [];
    const postingStub = new Proxy(
      {},
      {
        get: (_target, prop) => async (trx: any, sourceId: number) => {
          posted.push(`${String(prop)}:${sourceId}`);
          // Prompt 2: recovery resolves only over an ACTIVE posted
          // journal, so the stub posts one like the real handler.
          const sourceType = prop === 'postSale' ? 'sale' : 'pdc_cheque_payable_bounce';
          await sql`INSERT INTO journal_entries VALUES (${1000 + sourceId}, 't1', ${sourceType}, ${sourceId}, 'posted', NULL)`.execute(
            trx,
          );
          return { posted: true, journalEntryId: 1000 + sourceId };
        },
      },
    );
    const recovery = new AccountingRecoveryService(db, {} as never, postingStub as never);
    const result = await recovery.retryFailedPostings();
    assert.equal(result.attempted, 11);
    // Only the valid sale and the bounced-cheque bounce leg post.
    assert.deepEqual(posted.sort(), ['postPdcChequePayableBounce:8', 'postSale:2']);

    const rows = (
      await sql<{ source_type: string; source_id: number; resolved: boolean; error_message: string }>`
        SELECT source_type, source_id, resolved_at IS NOT NULL AS resolved, error_message
        FROM accounting_posting_failures ORDER BY id
      `.execute(db)
    ).rows;
    const byKey = new Map(rows.map((r) => [`${r.source_type}:${r.source_id}`, r]));
    const expectGate = (key: string, reasonPart: string) => {
      const row = byKey.get(key);
      assert.ok(row, key);
      assert.equal(row.resolved, true, `${key} resolved permanently`);
      assert.ok(row.error_message.includes(reasonPart), `${key} reason: ${row.error_message}`);
    };
    expectGate('sale:1', 'cancelled');
    expectGate('purchase:3', 'duplicate');
    expectGate('sales_return:4', 'cancelled');
    expectGate('customer_payment:5', 'cancelled');
    expectGate('supplier_payment_schedule_settlement:6', 'cancelled');
    expectGate('pdc_cheque_receive:7', 'bounced');
    expectGate('pdc_cheque_payable_bounce:9', 'invalid_state');
    expectGate('supplier_payment:404', 'deleted');
    assert.equal(byKey.get('sale:2')?.resolved, true, 'valid sale recovered');
    assert.equal(byKey.get('pdc_cheque_payable_bounce:8')?.resolved, true, 'bounce leg recovered');
    const unknown = byKey.get('delivery_rep_settlement:77');
    assert.equal(unknown?.resolved, false, 'unknown type stays unresolved and loud');
    assert.ok(unknown?.error_message.includes('No retry handler'));
    console.log('closure-batch2-a1-recovery-gate.spec: ok');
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

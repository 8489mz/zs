/* Prompt 5 [A1 + UPDATE immutability]: cancelled documents never
 * post on retry, recovery tasks for them resolve permanently, and
 * migration 0375 refuses direct UPDATE of posted financial history
 * while allowing the legitimate metadata transitions. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { migration as migration0375 } from '../../src/database/migrations/2040000000375_prompt5_financial_update_immutability';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

function testCancelledGuards(): void {
  const postSale = read('../../src/modules/accounting/services/sales-returns-posting/post-sale.ts');
  assert.ok(
    postSale.includes("'cancelled'") && postSale.includes('sale.cancelled_at != null'),
    'post-sale state check',
  );
  assert.ok(postSale.includes("'DOCUMENT_CANCELLED'"), 'post-sale coded refusal');
  const tradeIn = read('../../src/modules/accounting/services/purchases-treasury-posting/post-trade-in-purchase.ts');
  assert.ok(
    tradeIn.includes('source.cancelled_at != null') && tradeIn.includes("'DOCUMENT_CANCELLED'"),
    'trade-in check',
  );
  const paymentExpense = read(
    '../../src/modules/accounting/services/purchases-treasury-posting/post-customer-payment-expense.ts',
  );
  assert.ok(paymentExpense.includes('payment.cancelled_at != null'), 'customer payment check');
  assert.ok(paymentExpense.includes('expense.cancelled_at != null'), 'expense check');
  const recovery = read('../../src/modules/accounting/services/accounting-recovery.service.ts');
  // Closure batch 2 [A1]: the cancelled pre-check moved into the
  // central recovery gate, which every replay passes first.
  assert.ok(recovery.includes('checkRecoveryGate'), 'recovery pre-check');
  const gate = read('../../src/modules/accounting/services/accounting-recovery-gate.ts');
  assert.ok(gate.includes("status === 'cancelled'"), 'gate cancelled check');
  assert.ok(gate.includes('cancelled_at'), 'gate cancelled_at check');
  assert.ok(recovery.includes('Cancelled document: recovery skipped permanently'), 'permanent resolution');
  assert.ok(recovery.includes("'DOCUMENT_CANCELLED'"), 'handler refusal resolves permanently');
}

async function testTrigger(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await sql`
      CREATE TABLE journal_entries (
        id BIGSERIAL PRIMARY KEY, tenant_id TEXT, entry_no TEXT, entry_date DATE,
        description TEXT, source_type TEXT, source_id BIGINT, status TEXT,
        reversed_by_entry_id BIGINT, reversal_of_entry_id BIGINT, updated_at TIMESTAMPTZ
      )`.execute(db);
    await sql`
      CREATE TABLE journal_entry_lines (
        id BIGSERIAL PRIMARY KEY, tenant_id TEXT, journal_entry_id BIGINT,
        account_id BIGINT, debit NUMERIC, credit NUMERIC,
        is_reconciled BOOLEAN DEFAULT FALSE, reconciled_at TIMESTAMPTZ
      )`.execute(db);
    await sql`CREATE TABLE treasury_transactions (id BIGSERIAL PRIMARY KEY, tenant_id TEXT, amount NUMERIC, updated_at TIMESTAMPTZ)`.execute(
      db,
    );
    await migration0375.up(db);
    await migration0375.up(db); // idempotent re-run

    await sql`INSERT INTO journal_entries (id, tenant_id, entry_no, entry_date, description, source_type, source_id, status)
      VALUES (1, 't1', 'JE-TMP-x', '2026-12-01', 'sale', 'sale', 7, 'posted'),
             (2, 't1', 'JE-2', '2026-12-01', 'draft', 'manual', 0, 'draft')`.execute(db);
    await sql`INSERT INTO journal_entry_lines (id, tenant_id, journal_entry_id, account_id, debit, credit)
      VALUES (1, 't1', 1, 10, 100, 0)`.execute(db);
    await sql`INSERT INTO treasury_transactions (id, tenant_id, amount) VALUES (1, 't1', 50)`.execute(db);

    // Direct UPDATE of a posted journal is rejected.
    await assert.rejects(
      sql`UPDATE journal_entries SET description = 'rewritten' WHERE id = 1`.execute(db),
      /immutable/,
    );
    await assert.rejects(sql`UPDATE journal_entries SET status = 'cancelled' WHERE id = 1`.execute(db), /immutable/);
    await assert.rejects(sql`UPDATE journal_entry_lines SET debit = 999 WHERE id = 1`.execute(db), /immutable/);
    await assert.rejects(sql`UPDATE treasury_transactions SET amount = 999 WHERE id = 1`.execute(db), /immutable/);

    // Legitimate metadata transitions still work.
    await sql`UPDATE journal_entries SET entry_no = 'JE-000001' WHERE id = 1`.execute(db);
    await sql`UPDATE journal_entries SET reversed_by_entry_id = 3 WHERE id = 1`.execute(db);
    await assert.rejects(
      sql`UPDATE journal_entries SET reversed_by_entry_id = 4 WHERE id = 1`.execute(db),
      /immutable/,
      'reversal link stamped once only',
    );
    await sql`UPDATE journal_entry_lines SET is_reconciled = TRUE, reconciled_at = NOW() WHERE id = 1`.execute(db);
    await sql`UPDATE journal_entries SET description = 'edited draft' WHERE id = 2`.execute(db);

    // Transaction-local maintenance bypass, and only inside the tx.
    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.allow_financial_maintenance', 'on', true)`.execute(trx);
      await sql`UPDATE journal_entries SET description = 'maintenance' WHERE id = 1`.execute(trx);
    });
    await assert.rejects(
      sql`UPDATE journal_entries SET description = 'again' WHERE id = 1`.execute(db),
      /immutable/,
      'bypass ends with the transaction',
    );
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  testCancelledGuards();
  await testTrigger();
  console.log('prompt5-accounting-immutability.spec: ok');
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);

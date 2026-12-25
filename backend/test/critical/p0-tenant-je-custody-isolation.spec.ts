/*
 * P0-1 Tenant Isolation Regression Spec:
 * 1. allocateJournalNumber(trx, tenantId) isolates sequence counters AND
 *    PostgreSQL advisory locks per tenant (no cross-tenant counter leakage,
 *    no global lock contention between parallel tenants).
 * 2. DeliveryCustodyService.deliveryCustodyPartner(db, tenantId, saleId)
 *    filters both journal_entries and journal_entry_lines strictly by
 *    tenant_id (never leaks another tenant's rep custody partner on
 *    matching saleId or tampered line tenant_id).
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import {
  allocateJournalNumber,
  formatJournalEntryNo,
} from '../../src/modules/accounting/engines/journal-number.engine';
import { DeliveryCustodyService } from '../../src/modules/accounting/services/sales-returns-posting/delivery-custody';

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });

  try {
    await pg.exec(`
      CREATE TABLE journal_entries (
        id bigserial PRIMARY KEY,
        tenant_id text NOT NULL,
        account_id text NOT NULL DEFAULT 'a1',
        entry_no text NOT NULL,
        entry_date timestamptz NOT NULL DEFAULT NOW(),
        description text NOT NULL DEFAULT '',
        source_type text NOT NULL,
        source_id bigint,
        status text NOT NULL DEFAULT 'posted',
        reversed_by_entry_id bigint
      );
      CREATE UNIQUE INDEX journal_entries_tenant_entry_no_uidx
        ON journal_entries (tenant_id, entry_no);

      CREATE TABLE journal_entry_lines (
        id bigserial PRIMARY KEY,
        journal_entry_id bigint NOT NULL,
        tenant_id text NOT NULL,
        account_id bigint NOT NULL DEFAULT 1130,
        debit numeric NOT NULL DEFAULT 0,
        credit numeric NOT NULL DEFAULT 0,
        partner_type text NOT NULL DEFAULT 'none',
        partner_id bigint
      );
    `);

    // --- Part 1: allocateJournalNumber tenant isolation & per-tenant advisory lock ---

    // Fail-closed guards: non-transaction handle and empty tenant scope must reject.
    await assert.rejects(
      () => allocateJournalNumber(db, 't-alpha'),
      (err: any) => err?.code === 'JOURNAL_NUMBER_REQUIRES_TRANSACTION',
      'allocateJournalNumber must fail closed on a pool handle',
    );
    await assert.rejects(
      () => db.transaction().execute((trx) => allocateJournalNumber(trx, '   ')),
      (err: any) => err?.code === 'JOURNAL_NUMBER_REQUIRES_TENANT',
      'allocateJournalNumber must fail closed when tenantId is blank',
    );

    // Seed tenant t-alpha with a high legacy sequence number; t-beta has zero entries.
    await pg.exec(`
      INSERT INTO journal_entries (tenant_id, entry_no, source_type, source_id, status)
      VALUES ('t-alpha', 'JE-00005000', 'expense', 1, 'posted');
    `);

    const alphaResult = await db.transaction().execute(async (trx) => {
      const seq = await allocateJournalNumber(trx, 't-alpha');
      const locks = await sql<{ classid: number; objid: number }>`
        SELECT classid, objid FROM pg_locks
        WHERE locktype = 'advisory' AND granted = true
      `.execute(trx);
      await trx
        .insertInto('journal_entries')
        .values({
          tenant_id: 't-alpha',
          account_id: 'a-alpha',
          entry_no: formatJournalEntryNo(seq),
          entry_date: new Date('2026-12-09T10:00:00Z'),
          description: 'alpha entry',
          source_type: 'expense',
          source_id: 2,
          status: 'posted',
        } as any)
        .execute();
      return { seq, locks: locks.rows };
    });

    const betaResult = await db.transaction().execute(async (trx) => {
      const seq = await allocateJournalNumber(trx, 't-beta');
      const locks = await sql<{ classid: number; objid: number }>`
        SELECT classid, objid FROM pg_locks
        WHERE locktype = 'advisory' AND granted = true
      `.execute(trx);
      await trx
        .insertInto('journal_entries')
        .values({
          tenant_id: 't-beta',
          account_id: 'a-beta',
          entry_no: formatJournalEntryNo(seq),
          entry_date: new Date('2026-12-09T10:00:00Z'),
          description: 'beta entry',
          source_type: 'expense',
          source_id: 2,
          status: 'posted',
        } as any)
        .execute();
      return { seq, locks: locks.rows };
    });

    assert.equal(alphaResult.seq, 5001, 't-alpha must continue from its own max (5000 -> 5001)');
    assert.equal(betaResult.seq, 1, 't-beta must start at 1 (JE-00000001), never inherit t-alpha sequence counter');
    assert.equal(alphaResult.locks.length, 1, 't-alpha must hold exactly one advisory lock');
    assert.equal(betaResult.locks.length, 1, 't-beta must hold exactly one advisory lock');
    assert.equal(
      alphaResult.locks[0].classid,
      betaResult.locks[0].classid,
      'both tenants share the same lock namespace (classid)',
    );
    assert.notEqual(
      alphaResult.locks[0].objid,
      betaResult.locks[0].objid,
      't-alpha and t-beta must lock distinct tenant advisory keys (no global serialization)',
    );

    // Next allocation for t-beta increments only t-beta (1 -> 2), unaffected by t-alpha (5001).
    const betaNext = await db.transaction().execute((trx) => allocateJournalNumber(trx, 't-beta'));
    assert.equal(betaNext, 2, 't-beta next number must be 2, isolated from t-alpha 5001');

    // --- Part 2: DeliveryCustodyService.deliveryCustodyPartner tenant isolation ---

    const noop = (() => {
      throw new Error('Unexpected dependency call in deliveryCustodyPartner test');
    }) as any;
    const custody = new DeliveryCustodyService(noop, noop, noop, noop, noop, noop, noop);

    // Fail-closed on blank tenantId
    await assert.rejects(
      () => custody.deliveryCustodyPartner(db, '', 777),
      (err: any) => err?.code === 'TENANT_SCOPE_REQUIRED',
      'deliveryCustodyPartner must fail closed on blank tenantId',
    );

    // Seed custody reclassification for saleId = 777 ONLY in t-alpha (rep 42).
    const alphaCustodyEntry = await db
      .insertInto('journal_entries')
      .values({
        tenant_id: 't-alpha',
        account_id: 'a-alpha',
        entry_no: 'JE-00005002',
        entry_date: new Date('2026-12-09T10:05:00Z'),
        description: 'alpha dispatch custody',
        source_type: 'delivery_custody_reclassification',
        source_id: 777,
        status: 'posted',
      } as any)
      .returning('id')
      .executeTakeFirstOrThrow();

    await db
      .insertInto('journal_entry_lines')
      .values([
        {
          journal_entry_id: Number(alphaCustodyEntry.id),
          tenant_id: 't-alpha',
          account_id: 1130,
          debit: 250,
          credit: 0,
          partner_type: 'rep',
          partner_id: 42,
        } as any,
        {
          journal_entry_id: Number(alphaCustodyEntry.id),
          tenant_id: 't-alpha',
          account_id: 1130,
          debit: 0,
          credit: 250,
          partner_type: 'customer',
          partner_id: 1001,
        } as any,
      ])
      .execute();

    // t-beta has NO custody reclassification for saleId = 777 -> MUST NOT see t-alpha's rep 42.
    const betaBefore = await custody.deliveryCustodyPartner(db, 't-beta', 777);
    assert.deepEqual(
      betaBefore,
      { partnerType: 'none', partnerId: null },
      't-beta must not read t-alpha delivery custody partner for matching saleId',
    );

    // t-alpha sees its own rep 42.
    const alphaPartner = await custody.deliveryCustodyPartner(db, 't-alpha', 777);
    assert.deepEqual(
      alphaPartner,
      { partnerType: 'rep', partnerId: 42 },
      't-alpha must read its own rep custody partner',
    );

    // Seed t-beta's own custody entry for same saleId = 777, plus a poisoned cross-tenant line
    // with higher debit on the same journal_entry_id to prove journal_entry_lines is also tenant-scoped.
    const betaCustodyEntry = await db
      .insertInto('journal_entries')
      .values({
        tenant_id: 't-beta',
        account_id: 'a-beta',
        entry_no: 'JE-00000002',
        entry_date: new Date('2026-12-09T10:06:00Z'),
        description: 'beta dispatch custody',
        source_type: 'delivery_custody_reclassification',
        source_id: 777,
        status: 'posted',
      } as any)
      .returning('id')
      .executeTakeFirstOrThrow();

    await db
      .insertInto('journal_entry_lines')
      .values([
        {
          journal_entry_id: Number(betaCustodyEntry.id),
          tenant_id: 't-alpha', // cross-tenant poisoned line placed first
          account_id: 1130,
          debit: 999,
          credit: 0,
          partner_type: 'rep',
          partner_id: 42,
        } as any,
        {
          journal_entry_id: Number(betaCustodyEntry.id),
          tenant_id: 't-beta',
          account_id: 1130,
          debit: 180,
          credit: 0,
          partner_type: 'rep',
          partner_id: 99,
        } as any,
      ])
      .execute();

    const betaPartner = await custody.deliveryCustodyPartner(db, 't-beta', 777);
    assert.deepEqual(
      betaPartner,
      { partnerType: 'rep', partnerId: 99 },
      't-beta must read only its own tenant-scoped journal_entry_lines row (rep 99, not poisoned rep 42)',
    );

    console.log('p0-tenant-je-custody-isolation: all checks passed');
  } finally {
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

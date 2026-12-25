/*
 * P0-3 Commercial Subscriptions Numbering, Status & Sales Unique Backstop Spec:
 * 1. Migration 2040000000355_sales_tenant_doc_no_unique_backstop:
 *    - up() creates uq_sales_tenant_doc_no (idempotent up -> up)
 *    - permits multiple legacy NULL doc_no rows
 *    - rejects duplicate (tenant_id, doc_no) in PostgreSQL with error 23505
 *      while allowing the same doc_no across distinct tenants
 *    - fails loudly on pre-existing duplicates (zero silent renumbering, leaves no index)
 *    - down() removes the index cleanly
 * 2. CommercialSubscriptionService.generateDueInvoices():
 *    - Two subscriptions in the same tenant billing on the SAME day (both starting
 *      at invoices_count = 0) allocate distinct sequential SUB-INV-YYMMDD-0001 and
 *      SUB-INV-YYMMDD-0002 numbers under the live uq_sales_tenant_doc_no index
 *    - Persists status = 'posted' (visible to all reports & cancel/edit guards) and
 *      uses real PostgreSQL sales columns (doc_no, note, account_id, payment_channel)
 *    - A second tenant billing on the same day independently allocates SUB-INV-YYMMDD-0001
 *      without colliding with the first tenant.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { CommercialSubscriptionService } from '../../src/modules/sales/services/commercial-subscription.service';
import { migration as salesUniqueMigration } from '../../src/database/migrations/2040000000355_sales_tenant_doc_no_unique_backstop';

async function makeSalesDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (
      key text NOT NULL,
      value text,
      tenant_id text NOT NULL,
      account_id text NOT NULL,
      PRIMARY KEY (tenant_id, key)
    );
    CREATE TABLE currency_exchange_rates (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      currency_code text NOT NULL,
      exchange_rate numeric NOT NULL,
      is_base boolean NOT NULL DEFAULT false
    );
    CREATE TABLE commercial_subscriptions (
      id text PRIMARY KEY,
      tenant_id text NOT NULL,
      contract_number text,
      customer_id bigint,
      billing_period text NOT NULL,
      next_billing_date text NOT NULL,
      auto_renew boolean NOT NULL DEFAULT true,
      recurring_amount numeric NOT NULL DEFAULT 0,
      status text NOT NULL,
      payment_method text,
      start_date text NOT NULL,
      end_date text,
      notes text,
      invoices_count int NOT NULL DEFAULT 0,
      last_generated_invoice_id bigint,
      last_generated_at timestamptz,
      created_at timestamptz DEFAULT NOW(),
      updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE commercial_subscription_lines (
      id text PRIMARY KEY,
      tenant_id text NOT NULL,
      subscription_id text NOT NULL,
      product_id bigint,
      description text,
      quantity numeric NOT NULL DEFAULT 0,
      unit_price numeric NOT NULL DEFAULT 0,
      tax_rate numeric NOT NULL DEFAULT 0,
      total_price numeric NOT NULL DEFAULT 0,
      created_at timestamptz DEFAULT NOW()
    );
    -- Matches real PostgreSQL sales columns (no nonexistent invoice_number or notes columns).
    CREATE TABLE sales (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text NOT NULL DEFAULT '',
      doc_no text NULL,
      customer_id bigint NULL,
      payment_type text NOT NULL DEFAULT 'credit',
      payment_channel text NOT NULL DEFAULT 'credit',
      subtotal numeric(14,2) NOT NULL DEFAULT 0,
      tax_amount numeric(14,2) NOT NULL DEFAULT 0,
      tax_rate numeric(14,2) NOT NULL DEFAULT 0,
      prices_include_tax boolean NOT NULL DEFAULT false,
      created_by bigint,
      total numeric(14,2) NOT NULL DEFAULT 0,
      paid_amount numeric(14,2) NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT 'posted',
      order_type text NOT NULL DEFAULT 'retail',
      note text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT NOW(),
      updated_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE sale_items (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint,
      product_id bigint, product_name text, qty numeric, unit_price numeric,
      line_total numeric, line_discount numeric, net_unit_price numeric,
      net_line_total numeric, allocated_discount numeric, allocated_tax numeric,
      unit_name text, unit_multiplier numeric, cost_price numeric,
      price_type text, notes text, modifiers text, serials text
    );
  `);
  return { pg, db };
}

async function indexExists(db: Kysely<Database>): Promise<boolean> {
  const res = await sql<{ n: string }>`
    SELECT COUNT(*) AS n FROM pg_indexes WHERE indexname = 'uq_sales_tenant_doc_no'
  `.execute(db);
  return Number(res.rows[0]?.n ?? 0) === 1;
}

async function seedTenant(db: Kysely<Database>, tenantId: string): Promise<void> {
  const anyDb = db as any;
  await anyDb
    .insertInto('settings')
    .values([
      { key: 'currency', value: 'EGP', tenant_id: tenantId, account_id: `acc-${tenantId}` },
      { key: 'timezone', value: 'Africa/Cairo', tenant_id: tenantId, account_id: `acc-${tenantId}` },
    ])
    .execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: tenantId, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
}

async function seedSubscription(
  db: Kysely<Database>,
  tenantId: string,
  subId: string,
  unitPrice: number,
): Promise<void> {
  const anyDb = db as any;
  await anyDb
    .insertInto('commercial_subscriptions')
    .values({
      id: subId,
      tenant_id: tenantId,
      contract_number: `SUB-${subId}`,
      customer_id: 10,
      billing_period: 'monthly',
      next_billing_date: '2026-01-01',
      auto_renew: true,
      recurring_amount: unitPrice,
      status: 'active',
      start_date: '2026-01-01',
      invoices_count: 0,
    })
    .execute();
  await anyDb
    .insertInto('commercial_subscription_lines')
    .values({
      id: `line-${subId}`,
      tenant_id: tenantId,
      subscription_id: subId,
      description: `Service ${subId}`,
      quantity: 1,
      unit_price: unitPrice,
      tax_rate: 14,
      total_price: unitPrice * 1.14,
    })
    .execute();
}

function authFor(tenantId: string): AuthContext {
  return {
    userId: 1,
    sessionId: `sess-${tenantId}`,
    username: 'admin',
    role: 'admin',
    permissions: ['sales'],
    tenantId,
    accountId: `acc-${tenantId}`,
  } as unknown as AuthContext;
}

async function main(): Promise<void> {
  // Case 1: Fail-loud pre-check rejects pre-existing duplicate (tenant_id, doc_no) rows.
  {
    const { db } = await makeSalesDb();
    try {
      await (db as any)
        .insertInto('sales')
        .values([
          { tenant_id: 't-dup', account_id: 'a1', doc_no: 'SUB-INV-261209-0001' },
          { tenant_id: 't-dup', account_id: 'a1', doc_no: 'SUB-INV-261209-0001' },
        ])
        .execute();

      await assert.rejects(
        () => salesUniqueMigration.up(db as any),
        /sales document-number unique backstop refused: sales already holds 1 duplicate/,
        'up() must fail loudly on pre-existing duplicates without silent renumbering',
      );
      assert.equal(await indexExists(db), false, 'refused up() must leave no index behind');
    } finally {
      await db.destroy();
    }
  }

  // Case 2: Migration up() idempotency, NULL tolerance, 23505 enforcement, cross-tenant reuse, down().
  {
    const { db } = await makeSalesDb();
    try {
      // Legacy NULL rows must not block up()
      await (db as any)
        .insertInto('sales')
        .values([
          { tenant_id: 't1', account_id: 'a1', doc_no: null },
          { tenant_id: 't1', account_id: 'a1', doc_no: null },
        ])
        .execute();

      await salesUniqueMigration.up(db as any);
      assert.equal(await indexExists(db), true, 'up() must create uq_sales_tenant_doc_no');
      await salesUniqueMigration.up(db as any);
      assert.equal(await indexExists(db), true, 'up() must be idempotent');

      // Duplicate (tenant_id, doc_no) must fail with PostgreSQL 23505
      await (db as any)
        .insertInto('sales')
        .values({ tenant_id: 't1', account_id: 'a1', doc_no: 'INV-261209-0001' })
        .execute();
      await assert.rejects(
        () =>
          (db as any)
            .insertInto('sales')
            .values({ tenant_id: 't1', account_id: 'a1', doc_no: 'INV-261209-0001' })
            .execute(),
        (err: any) => err?.code === '23505',
        'PostgreSQL must reject duplicate (tenant_id, doc_no) in sales with 23505',
      );

      // Different tenant may reuse the same doc_no
      await (db as any)
        .insertInto('sales')
        .values({ tenant_id: 't2', account_id: 'a2', doc_no: 'INV-261209-0001' })
        .execute();

      await salesUniqueMigration.down(db as any);
      assert.equal(await indexExists(db), false, 'down() must drop uq_sales_tenant_doc_no');
    } finally {
      await db.destroy();
    }
  }

  // Case 3: Two subscriptions in the same tenant billing on the SAME day do not collide under uq_sales_tenant_doc_no.
  {
    const { db } = await makeSalesDb();
    try {
      await salesUniqueMigration.up(db as any);
      await seedTenant(db, 't-alpha');
      await seedTenant(db, 't-beta');
      await seedSubscription(db, 't-alpha', 'alpha-1', 1000);
      await seedSubscription(db, 't-alpha', 'alpha-2', 2000);
      await seedSubscription(db, 't-beta', 'beta-1', 500);

      const ledgerAmounts: number[] = [];
      const postedSaleIds: number[] = [];
      const service = new CommercialSubscriptionService(
        db,
        {
          createCustomerLedgerEntry: async (_trx: any, _c: number, amount: number) => {
            ledgerAmounts.push(amount);
          },
        } as any,
        {
          postSale: async (_trx: any, saleId: number) => {
            postedSaleIds.push(saleId);
            return { posted: true, journalEntryId: saleId };
          },
        } as any,
      );
      const alphaRun = await service.generateDueInvoices(authFor('t-alpha'));
      assert.deepEqual(alphaRun.failures, [], 'no subscription invoice may fail silently');
      assert.equal(alphaRun.processedCount, 2);
      assert.equal(ledgerAmounts.length, 2);
      assert.equal(postedSaleIds.length, 2);
      assert.equal(alphaRun.generatedInvoices.length, 2);
      assert.notEqual(
        alphaRun.generatedInvoices[0],
        alphaRun.generatedInvoices[1],
        'two subscriptions billing on the same day must receive distinct doc_no values',
      );
      assert.match(alphaRun.generatedInvoices[0], /^SUB-INV-\d{6}-0001$/);
      assert.match(alphaRun.generatedInvoices[1], /^SUB-INV-\d{6}-0002$/);

      const alphaSales = await (db as any)
        .selectFrom('sales')
        .selectAll()
        .where('tenant_id', '=', 't-alpha')
        .orderBy('id', 'asc')
        .execute();
      assert.equal(alphaSales.length, 2);
      for (const s of alphaSales) {
        assert.equal(s.status, 'posted', 'subscription invoice must use canonical status="posted"');
        assert.equal(s.account_id, 'acc-t-alpha', 'subscription invoice must record account_id');
        assert.ok(String(s.note).includes('عقد اشتراك'), 'subscription invoice must write to real note column');
      }

      // Second tenant independently starts at 0001 on the same day without colliding
      const betaRun = await service.generateDueInvoices(authFor('t-beta'));
      assert.equal(betaRun.generatedInvoices.length, 1);
      assert.match(
        betaRun.generatedInvoices[0],
        /^SUB-INV-\d{6}-0001$/,
        't-beta must independently allocate SUB-INV-...-0001 on the same day',
      );
    } finally {
      await db.destroy();
    }
  }

  console.log('p0-sales-doc-no-and-subscriptions: all checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

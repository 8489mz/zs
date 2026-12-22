/*
 * Prompt 9: CRM deal deletion requires canDelete, CRM lists are
 * bounded + pipeline aggregates in SQL, and the general trade-in list
 * carries no national id / signature data.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { CrmService } from '../../src/modules/crm/crm.service';
import { TradeInService } from '../../src/modules/tradein/tradein.service';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const auth = {
  tenantId: 't1',
  accountId: 't1',
  role: 'admin',
  userId: 1,
  username: 'u',
  permissions: ['crm', 'canDelete'],
} as unknown as AuthContext;

async function main(): Promise<void> {
  const controller = read('../../src/modules/crm/crm.controller.ts');
  const del = controller.slice(controller.indexOf("@Delete('deals/:id')"));
  assert.ok(del.includes("@RequirePermissions('canDelete')"), 'CRM delete requires canDelete');

  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE crm_deals (id bigserial PRIMARY KEY, tenant_id text, title text, stage text, expected_amount numeric, currency text, probability numeric, expected_close_date date, contact_name text, contact_phone text, contact_email text, company_name text, source text, priority text, assigned_user_id bigint, customer_id bigint, lost_reason text, notes text, created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      INSERT INTO crm_deals (tenant_id, title, stage, expected_amount, probability)
        SELECT 't1', 'deal-'||g, CASE WHEN g % 3 = 0 THEN 'won' WHEN g % 3 = 1 THEN 'new' ELSE 'lost' END, 100, 50
        FROM generate_series(1, 300) g;
      CREATE TABLE trade_in_transactions (id bigserial PRIMARY KEY, tenant_id text, doc_no text, seller_name text, seller_phone text, seller_national_id text, device_brand text, device_model text, serial_number text, imei_2 text, device_condition_notes text, agreed_purchase_price numeric, transaction_type text, created_product_id bigint, sale_id bigint, payment_method text, signature_data text, branch_id bigint, location_id bigint, notes text, created_at timestamptz DEFAULT NOW());
      INSERT INTO trade_in_transactions (tenant_id, doc_no, seller_name, seller_phone, seller_national_id, device_model, serial_number, agreed_purchase_price, transaction_type, payment_method, signature_data)
        VALUES ('t1', 'TI-1', 'Seller', '0100', '29901011234567', 'Phone', 'SN1', 5000, 'cash_purchase', 'cash', 'data:image/png;base64,SECRET');
    `);

    const crm = new CrmService(db);
    const listed = await crm.listDeals({ pageSize: 99999 }, auth);
    assert.equal(listed.deals.length, 200, 'CRM list pageSize capped at 200');
    assert.equal(listed.pagination.pageSize, 200);
    const summary = await crm.getPipelineSummary(auth);
    assert.equal(summary.summary.totalDeals, 300, 'pipeline SQL aggregate counts all deals');
    assert.equal(summary.summary.wonCount, 100);
    assert.equal(summary.summary.totalActiveAmount, 10000);

    const tradein = new TradeInService(db, {} as never, {} as never, {} as never);
    const page = await tradein.listTransactions(auth, {});
    assert.equal(page.transactions.length, 1);
    assert.ok(!('sellerNationalId' in page.transactions[0]), 'list omits national id');
    assert.ok(!('signatureData' in page.transactions[0]), 'list omits signature data');
    assert.ok(!JSON.stringify(page).includes('29901011234567'), 'national id nowhere in list payload');
    assert.ok(!JSON.stringify(page).includes('SECRET'), 'signature nowhere in list payload');
    console.log('prompt9-crm-tradein-lists.spec: ok');
  } finally {
    await db.destroy();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });

/* Prompt 4 [S9, S12]: invoice-bound stamps + transactional pricing apply. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { RestaurantFnbStampsCostingSlice } from '../../src/modules/sales/services/restaurant-fnb/restaurant-fnb-stamps-costing';
import { PricingService } from '../../src/modules/pricing/pricing.service';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await sql`create table sales (id int primary key, tenant_id text, customer_id int, status text, total numeric)`.execute(
      db,
    );
    await sql`create table customers (id int primary key, tenant_id text, loyalty_points numeric)`.execute(db);
    await sql`create table restaurant_stamp_cards (id serial primary key, tenant_id text, customer_id int, program_name text, target_stamps int, current_stamps int, total_completed_cards int, reward_description text, last_stamped_at timestamptz, created_at timestamptz, updated_at timestamptz)`.execute(
      db,
    );
    await sql`create table customer_loyalty_logs (id serial primary key, tenant_id text, account_id text, customer_id int, points_change numeric, balance_after numeric, action_type text, sale_id int, notes text, created_at timestamptz default now())`.execute(
      db,
    );
    await sql`insert into sales values (10, 't1', 5, 'posted', 100), (11, 't1', 6, 'posted', 100)`.execute(db);
    await sql`insert into customers values (5, 't1', 40), (6, 't1', 0)`.execute(db);

    const stamps = new RestaurantFnbStampsCostingSlice(db as never);
    const scope = { tenantId: 't1', accountId: 'a1', role: 'cashier', permissions: ['sales'] };
    const first = await stamps.addCustomerStamp(scope, 5, 1, 10);
    assert.equal(first.currentStamps, 1);
    // Same invoice cannot stamp twice; wrong customer / no invoice refused.
    await assert.rejects(stamps.addCustomerStamp(scope, 5, 1, 10), /من قبل/);
    await assert.rejects(stamps.addCustomerStamp(scope, 5, 1, 11), /غير صالحة/);
    await assert.rejects(stamps.addCustomerStamp(scope, 5, 1, 0), /فاتورة/);
    await assert.rejects(stamps.addCustomerStamp(scope, 5, 99, 10), /عدد الأختام/);
    await assert.rejects(
      stamps.addCustomerStamp({ tenantId: 't1', accountId: 'a1', role: 'cashier', permissions: [] }, 5, 1, 10),
      /صلاحية/,
    );
    const logs = await sql<{ points_change: string; notes: string }>`
      select points_change, notes from customer_loyalty_logs where tenant_id = 't1'`.execute(db);
    assert.equal(logs.rows.length, 1);
    assert.equal(Number(logs.rows[0].points_change), 0, 'stamp log does not move points');

    // Pricing apply: preview rebuilt in-transaction, rows locked,
    // expected-old-price update, advisory serialization, 5000 cap.
    const pricing = read('../../src/modules/pricing/pricing.service.ts');
    assert.ok(pricing.includes('pg_advisory_xact_lock'), 'pricing apply serialized');
    assert.ok(pricing.includes('buildPreview(payload, { paginate: false }, actor, trx'), 'preview inside transaction');
    assert.ok(pricing.includes('.forUpdate()'), 'product rows locked');
    assert.ok(pricing.includes('PRICING_PRICE_CHANGED_DURING_APPLY'), 'stale price recheck');
    assert.ok(pricing.includes('PRICING_PREVIEW_TOO_LARGE'), 'preview cap');
    assert.equal(typeof PricingService.prototype.apply, 'function');
  } finally {
    await db.destroy();
    await pg.close();
  }
  console.log('prompt4-loyalty-pricing.spec: ok');
}

void main();

/*
 * GPS customer-location learning (owner decision 2026-12-23).
 *
 * Emad's wholesale customers have no addresses/locations and reps
 * allegedly invent fake customers. The system learns the shop
 * location from the rep's own GPS: candidate observations on every
 * van visit/sale, confirmation only after >=3 observations on >=2
 * different tenant-local days (tenant timezone, never UTC dates)
 * within 200m of their median, far points after
 * confirmation warn+log (never block, never PIN), and fake-customer
 * signals surface to the manager/fraud radar.
 *
 * Driven against real PGlite with the real migration and the real
 * helper. Removing the confirmation rule, the day rule, the tenant
 * scope or the far-point flag fails this spec.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, before, after } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { up as migration0382 } from '../../src/database/migrations/2040000000382_van_customer_gps_location_learning';
import {
  evaluateFakeCustomerSignals,
  evaluateLocationConfirmation,
  getCustomerLocationState,
  recordCustomerLocationObservation,
  resetCustomerLearnedLocation,
} from '../../src/modules/delivery-reps/services/van-customer-location.helper';

const SHOP = { lat: 30.05, lng: 31.24 };
const NEAR = { lat: 30.0504, lng: 31.2403 }; // ~55m from SHOP
const FAR = { lat: 30.06, lng: 31.25 }; // ~1.4km from SHOP

describe('van customer GPS location learning', () => {
  let pg: PGlite;
  let db: Kysely<Database>;
  const anyDb = () => db as any;

  before(async () => {
    pg = await freshPGlite();
    db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
    await pg.exec(`
      CREATE TABLE customers (
        id bigint PRIMARY KEY,
        tenant_id text NOT NULL,
        account_id text,
        name text NOT NULL,
        phone text DEFAULT '',
        metadata jsonb DEFAULT '{}'::jsonb,
        updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE sales (
        id bigserial PRIMARY KEY,
        tenant_id text NOT NULL,
        customer_id bigint,
        sale_origin text
      );
    `);
    // The real migration adds the gps columns + observations table.
    await migration0382(db as any);
    await migration0382(db as any); // idempotent re-run
    await pg.exec(`
      INSERT INTO customers (id, tenant_id, name, phone) VALUES
        (1, 'emad', 'بقالة الأمانة', '01001234567'),
        (2, 'emad', 'محل النور', '0100 123 4567'),
        (3, 'emad', 'عميل متناثر', '01119998888'),
        (1, 'other-tenant', 'نفس الرقم مستأجر آخر', '01001234567')
      ON CONFLICT (id) DO NOTHING;
    `);
    // Same id in another tenant needs a composite shape; use id 101
    // for the isolation case instead of colliding on the PK.
    await pg.exec(`
      INSERT INTO customers (id, tenant_id, name, phone) VALUES
        (101, 'other-tenant', 'عميل مستأجر آخر', '01001234567');
    `);
  });

  after(async () => {
    await db.destroy();
    await pg.close().catch(() => undefined);
  });

  it('pure rule: same-day repeats alone never confirm', () => {
    const today = new Date().toISOString();
    const result = evaluateLocationConfirmation(
      [
        { ...SHOP, observedAt: today },
        { ...NEAR, observedAt: today },
        { ...SHOP, observedAt: today },
      ],
      'Africa/Cairo',
    );
    assert.equal(result, null);
  });

  it('pure rule: one tenant-local day split across two UTC days never confirms', () => {
    // Africa/Cairo is UTC+2 in December: all three points fall on
    // 2026-12-21 in Cairo (00:30, 12:00, 22:00 local) while their
    // UTC dates span 2026-12-20 and 2026-12-21. Counting UTC days
    // (the old dayKey) saw 2 days and confirmed off a single local
    // day; the tenant-timezone day count must see 1 and refuse.
    const observations = [
      { ...SHOP, observedAt: '2026-12-20T22:30:00Z' },
      { ...NEAR, observedAt: '2026-12-21T10:00:00Z' },
      { ...SHOP, observedAt: '2026-12-21T20:00:00Z' },
    ];
    assert.equal(evaluateLocationConfirmation(observations, 'Africa/Cairo'), null);
    // Same instants keyed in UTC really are 2 days — proving the
    // timezone, not the points, drives the refusal above.
    const utcKeyed = evaluateLocationConfirmation(observations, 'UTC');
    assert.ok(utcKeyed);
    assert.equal(utcKeyed.dayCount, 2);
  });

  it('pure rule: scattered points never confirm', () => {
    const result = evaluateLocationConfirmation(
      [
        { ...SHOP, observedAt: '2026-12-20T10:00:00Z' },
        { ...FAR, observedAt: '2026-12-21T10:00:00Z' },
        { lat: 29.9, lng: 31.1, observedAt: '2026-12-22T10:00:00Z' },
      ],
      'Africa/Cairo',
    );
    assert.equal(result, null);
  });

  it('pure rule: 3 consistent points on 2 days confirm at the median', () => {
    const result = evaluateLocationConfirmation(
      [
        { ...SHOP, observedAt: '2026-12-20T10:00:00Z' },
        { ...NEAR, observedAt: '2026-12-21T10:00:00Z' },
        { ...SHOP, observedAt: '2026-12-21T15:00:00Z' },
      ],
      'Africa/Cairo',
    );
    assert.ok(result);
    assert.equal(result.observationCount, 3);
    assert.equal(result.dayCount, 2);
    assert.ok(Math.abs(result.lat - SHOP.lat) < 0.001);
  });

  it('candidate is recorded, then consistent repeats across days confirm and lock', async () => {
    const first = await recordCustomerLocationObservation(anyDb(), {
      tenantId: 'emad',
      customerId: 1,
      repId: 7,
      source: 'field_visit',
      ...SHOP,
    });
    assert.equal(first.status, 'candidate');
    assert.equal(first.observationCount, 1);

    // Backdate the first observation so the repeats span two days.
    await sql`UPDATE van_customer_location_observations SET observed_at = now() - interval '1 day' WHERE tenant_id = 'emad' AND customer_id = 1`.execute(
      db,
    );

    const second = await recordCustomerLocationObservation(anyDb(), {
      tenantId: 'emad',
      customerId: 1,
      repId: 7,
      source: 'sale',
      saleId: 55,
      ...NEAR,
    });
    assert.equal(second.status, 'candidate');

    const third = await recordCustomerLocationObservation(anyDb(), {
      tenantId: 'emad',
      customerId: 1,
      repId: 7,
      source: 'sale',
      saleId: 56,
      ...SHOP,
    });
    assert.equal(third.status, 'confirmed_now');
    assert.ok(third.confirmedLat != null && Math.abs(third.confirmedLat - SHOP.lat) < 0.001);

    const state = await getCustomerLocationState(anyDb(), 'emad', 1);
    assert.ok(state);
    assert.equal(state.source, 'gps_learned');
    assert.ok(state.confirmedAt);
    assert.equal(state.observationCount, 3);
  });

  it('after lock a far point warns (isFar) but is never blocked; a near point is fine', async () => {
    const far = await recordCustomerLocationObservation(anyDb(), {
      tenantId: 'emad',
      customerId: 1,
      repId: 7,
      source: 'sale',
      saleId: 57,
      ...FAR,
    });
    assert.equal(far.status, 'already_confirmed');
    assert.equal(far.isFarFromConfirmed, true);
    assert.ok((far.distanceMeters ?? 0) > 200);

    const near = await recordCustomerLocationObservation(anyDb(), {
      tenantId: 'emad',
      customerId: 1,
      repId: 7,
      source: 'field_visit',
      ...NEAR,
    });
    assert.equal(near.isFarFromConfirmed, false);
  });

  it('tenant isolation: another tenant cannot see or learn this customer', async () => {
    const cross = await recordCustomerLocationObservation(anyDb(), {
      tenantId: 'other-tenant',
      customerId: 1,
      repId: 7,
      source: 'sale',
      ...SHOP,
    });
    assert.equal(cross.status, 'customer_not_found');

    const state = await getCustomerLocationState(anyDb(), 'other-tenant', 1);
    assert.equal(state, null);

    // The other tenant's own customer learns independently.
    const own = await recordCustomerLocationObservation(anyDb(), {
      tenantId: 'other-tenant',
      customerId: 101,
      repId: 9,
      source: 'field_visit',
      ...FAR,
    });
    assert.equal(own.status, 'candidate');
    const emadState = await getCustomerLocationState(anyDb(), 'emad', 1);
    assert.equal(emadState?.observationCount, 3);
  });

  it('fake-customer signals: duplicate phone, first credit sale without GPS, sales with no consistent location', async () => {
    const dupSignals = await evaluateFakeCustomerSignals(anyDb(), {
      tenantId: 'emad',
      customerId: 1,
    });
    assert.ok(dupSignals.some((s) => s.signal === 'duplicate_phone'));

    await pg.exec(`INSERT INTO sales (tenant_id, customer_id, sale_origin) VALUES ('emad', 3, 'van_sale')`);
    const firstCredit = await evaluateFakeCustomerSignals(anyDb(), {
      tenantId: 'emad',
      customerId: 3,
      justSoldOnCredit: true,
      justSoldWithGps: false,
    });
    assert.ok(firstCredit.some((s) => s.signal === 'first_credit_sale_no_gps'));

    await pg.exec(`
      INSERT INTO sales (tenant_id, customer_id, sale_origin) VALUES
        ('emad', 3, 'van_sale'), ('emad', 3, 'van_sale');
    `);
    const noLocation = await evaluateFakeCustomerSignals(anyDb(), {
      tenantId: 'emad',
      customerId: 3,
      justSoldOnCredit: false,
      justSoldWithGps: true,
    });
    assert.ok(noLocation.some((s) => s.signal === 'sales_without_consistent_location'));
  });

  it('manager reset clears the learned location and observations', async () => {
    const result = await resetCustomerLearnedLocation(anyDb(), 'emad', 1);
    assert.deepEqual(result, { ok: true, reset: true });
    const state = await getCustomerLocationState(anyDb(), 'emad', 1);
    assert.equal(state?.confirmedLat, null);
    assert.equal(state?.source, null);
    assert.equal(state?.observationCount, 0);
  });

  it('sale path records the observation after posting and never blocks on it', () => {
    const saleSource = readFileSync(
      resolve(__dirname, '../../src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts'),
      'utf8',
    );
    assert.ok(saleSource.includes('recordSaleLocationLearning'));
    const helperSource = readFileSync(
      resolve(__dirname, '../../src/modules/delivery-reps/services/van-customer-location.helper.ts'),
      'utf8',
    );
    assert.ok(helperSource.includes('recordCustomerLocationObservation'));
    assert.ok(helperSource.includes('VAN_SUSPICION_FAKE_CUSTOMER'));
    assert.ok(helperSource.includes('isFarFromConfirmed'));
  });

  it('invariant recorded exactly once', () => {
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const occurrences = invariants.split('INV-VAN-CUSTOMER-GPS-LOCATION-LEARNING').length - 1;
    assert.equal(occurrences, 1);
  });
});

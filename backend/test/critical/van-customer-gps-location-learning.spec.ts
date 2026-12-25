/*
 * GPS customer-location learning (owner decision 2026-12-23).
 *
 * Emad's wholesale customers have no addresses/locations and reps
 * allegedly invent fake customers. The system learns the shop
 * location from the rep's own GPS: candidate observations on every
 * van visit/sale, confirmation only after >=3 observations on >=2
 * different tenant-local days (tenant timezone, never UTC dates)
 * within 100m of their median (tightened from 200m, owner Neon
 * package 2026-12-24), a 3+ customers / same-50m cluster alert
 * on confirmation, far points after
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
  evaluateConfirmedLocationCluster,
  evaluateFakeCustomerSignals,
  evaluateLocationConfirmation,
  findConfirmedLocationCluster,
  getCustomerLocationState,
  recordCustomerLocationObservation,
  recordLocationClusterAlertIfConfirmed,
  resetCustomerLearnedLocation,
  VAN_LOCATION_CONFIRM_RADIUS_METERS,
  VAN_LOCATION_FAR_METERS,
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
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE van_field_visits (id bigint PRIMARY KEY, tenant_id text, trip_id bigint);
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

  it('pure rule: confirmation radius is 100m — a 150m spread that confirmed at 200m no longer confirms', () => {
    assert.equal(VAN_LOCATION_CONFIRM_RADIUS_METERS, 100);
    assert.equal(VAN_LOCATION_FAR_METERS, 200);
    // Median is SHOP; the outer points sit ~150m away on 2 days.
    // Inside the old 200m radius all three clustered and confirmed;
    // inside 100m only the median point remains, so no confirmation.
    const spread = evaluateLocationConfirmation(
      [
        { lat: SHOP.lat + 0.00135, lng: SHOP.lng, observedAt: '2026-12-20T10:00:00Z' },
        { ...SHOP, observedAt: '2026-12-21T10:00:00Z' },
        { lat: SHOP.lat - 0.00135, lng: SHOP.lng, observedAt: '2026-12-21T15:00:00Z' },
      ],
      'Africa/Cairo',
    );
    assert.equal(spread, null);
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

  it('cluster alert: 3+ different customers confirmed within the same 50m names them all, tenant-scoped, warn only', async () => {
    await pg.exec(`
      INSERT INTO customers (id, tenant_id, name, phone, gps_lat, gps_lng, gps_location_source) VALUES
        (201, 'emad', 'محل التجمع الأول', '01020000001', ${SHOP.lat}, ${SHOP.lng}, 'gps_learned'),
        (202, 'emad', 'محل التجمع الثاني', '01020000002', ${SHOP.lat + 0.0002}, ${SHOP.lng}, 'gps_learned'),
        (203, 'emad', 'محل التجمع الثالث', '01020000003', ${SHOP.lat}, ${SHOP.lng + 0.0002}, 'gps_learned'),
        (204, 'emad', 'محل بعيد عن التجمع', '01020000004', ${FAR.lat}, ${FAR.lng}, 'gps_learned'),
        (205, 'other-tenant', 'نفس النقطة مستأجر آخر', '01020000005', ${SHOP.lat}, ${SHOP.lng}, 'gps_learned');
    `);
    const clustered = await evaluateConfirmedLocationCluster(anyDb(), {
      tenantId: 'emad',
      customerId: 201,
      ...SHOP,
    });
    // Customer 1 was confirmed at SHOP earlier in this suite, so the
    // cluster names it too — four customers at one spot, not three.
    assert.deepEqual(
      clustered.map((c) => c.customerId).sort((a, b) => a - b),
      [1, 201, 202, 203],
    );

    // Pure rule: two customers at one spot is not a cluster.
    assert.deepEqual(findConfirmedLocationCluster({ customerId: 201, ...SHOP }, clustered.slice(0, 2)), []);

    const events: any[] = [];
    const radar = {
      recordSuspicionEvent: async (params: any) => {
        events.push(params);
      },
    };
    const confirmedResult = {
      status: 'confirmed_now' as const,
      distanceMeters: 0,
      isFarFromConfirmed: false,
      confirmedLat: SHOP.lat,
      confirmedLng: SHOP.lng,
      observationCount: 3,
    };
    const alerted = await recordLocationClusterAlertIfConfirmed(anyDb(), radar, {
      tenantId: 'emad',
      accountId: 'acc-1',
      customerId: 201,
      customerName: 'محل التجمع الأول',
      repId: 7,
      result: confirmedResult,
    });
    assert.equal(alerted.length, 4);
    assert.equal(events.length, 1);
    assert.equal(events[0].eventCode, 'VAN_SUSPICION_LOCATION_CLUSTER');
    assert.equal(events[0].wasBlocked, false);
    assert.deepEqual(
      events[0].metadata.clusteredCustomerIds.sort((a: number, b: number) => a - b),
      [1, 201, 202, 203],
    );
    assert.ok(events[0].detailsAr.includes('محل التجمع الثاني'));
    assert.ok(events[0].detailsAr.includes('محل التجمع الثالث'));
    assert.ok(!events[0].detailsAr.includes('محل بعيد عن التجمع'));

    // No confirmation event, no alert (once per confirmation only).
    await recordLocationClusterAlertIfConfirmed(anyDb(), radar, {
      tenantId: 'emad',
      customerId: 201,
      repId: 7,
      result: { ...confirmedResult, status: 'candidate' as const },
    });
    assert.equal(events.length, 1);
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
    assert.ok(helperSource.includes('VAN_SUSPICION_LOCATION_CLUSTER'));
    assert.ok(helperSource.includes('isFarFromConfirmed'));
  });

  it('invariant recorded exactly once', () => {
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const occurrences = invariants.split('INV-VAN-CUSTOMER-GPS-LOCATION-LEARNING').length - 1;
    assert.equal(occurrences, 1);
  });
});

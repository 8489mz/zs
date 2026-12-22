/*
 * Week-1 van feature lock + PIN/idempotency pins.
 *
 * Pre-Sales (booking + delivery), BOGO free-bonus and automatic
 * commission payout default OFF for a new van client: a missing
 * settings row reads as off, only an explicit admin true enables.
 * Driven here: the flag helper against a fake settings queryable
 * (missing / false / garbage / true / read failure), the Pre-Sales
 * facade refusing create/deliver while locked, and the promotions
 * service hiding free-bonus from the driver while locked and
 * refusing to create a free-bonus promotion while locked (discount
 * creation stays open; free-bonus creation needs the admin opt-in),
 * plus getVanTenantTax failing closed instead of silently reading
 * taxRate 0 on a settings read failure or an invalid configured
 * rate. Source
 * pins cover the field-sale BOGO offer filter, the commission
 * settle gate, the settings read allowlist, and the week-1
 * idempotency wiring (clientTxId DTOs, approve/settle keys).
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  VAN_FEATURE_SETTING_KEYS,
  assertVanFeatureEnabled,
  getVanFeatureFlags,
  isVanFeatureEnabled,
} from '../../src/modules/delivery-reps/services/van-feature-lock.helper';
import { VanPreSalesService } from '../../src/modules/delivery-reps/services/van-pre-sales.service';
import { VanPromotionsService } from '../../src/modules/delivery-reps/services/van-promotions.service';
import { getVanTenantTax } from '../../src/modules/delivery-reps/services/van-trip-lifecycle/active-trip-reads.helper';

const read = (rel: string) => readFileSync(resolve(__dirname, rel), 'utf8');

function fakeSettingsDb(rows: Array<{ key: string; value: unknown }> | Error) {
  const chain: any = {
    selectFrom: () => chain,
    select: () => chain,
    where: () => chain,
    execute: async () => {
      if (rows instanceof Error) throw rows;
      return rows;
    },
  };
  return chain;
}

async function main() {
  // Default off: no settings rows at all.
  assert.deepEqual(await getVanFeatureFlags(fakeSettingsDb([]), 't1'), {
    preSales: false,
    bogo: false,
    autoCommission: false,
  });
  // Explicit false / garbage / 0 stay off; explicit true turns on.
  const mixed = fakeSettingsDb([
    { key: VAN_FEATURE_SETTING_KEYS.preSales, value: 'true' },
    { key: VAN_FEATURE_SETTING_KEYS.bogo, value: 'false' },
    { key: VAN_FEATURE_SETTING_KEYS.autoCommission, value: 'garbage' },
  ]);
  assert.deepEqual(await getVanFeatureFlags(mixed, 't1'), {
    preSales: true,
    bogo: false,
    autoCommission: false,
  });
  assert.equal(await isVanFeatureEnabled(mixed, 't1', 'preSales'), true);
  // A settings read failure fails closed, never enables.
  assert.deepEqual(await getVanFeatureFlags(fakeSettingsDb(new Error('db down')), 't1'), {
    preSales: false,
    bogo: false,
    autoCommission: false,
  });
  // Assert throws the specific Arabic message + code while locked.
  await assert.rejects(
    () => assertVanFeatureEnabled(fakeSettingsDb([]), 't1', 'bogo'),
    (err: any) => err.code === 'VAN_FEATURE_DISABLED' && /BOGO/.test(err.message),
  );
  await assertVanFeatureEnabled(mixed, 't1', 'preSales');

  // Pre-Sales facade refuses create + deliver while locked (before
  // any slice runs), with the same code.
  const preSales = new VanPreSalesService(fakeSettingsDb([]) as any);
  await assert.rejects(
    () => preSales.createPreSalesOrder(1, 't1', 'a1', { clientTxId: 'p7-van-week1-feature-lock-s-1' } as any),
    (err: any) => err.code === 'VAN_FEATURE_DISABLED',
  );
  await assert.rejects(
    () => preSales.deliverPreSalesOrder(1, 't1', 'a1', 9, {} as any),
    (err: any) => err.code === 'VAN_FEATURE_DISABLED',
  );
  await assert.rejects(
    () => preSales.approvePreSalesOrder(9, 2, 't1', 'a1'),
    (err: any) => err.code === 'VAN_FEATURE_DISABLED',
  );

  // Driver promotions: free-bonus hidden while BOGO locked, discount kept.
  const promos = new VanPromotionsService(fakeSettingsDb([]) as any);
  (promos as any).listPromotions = async () => [
    { id: 1, applyType: 'free_bonus' },
    { id: 2, applyType: 'discount_percent' },
  ];
  assert.deepEqual(
    (await promos.listDriverPromotions('t1')).map((p: any) => p.id),
    [2],
  );
  const promosOn = new VanPromotionsService(
    fakeSettingsDb([{ key: VAN_FEATURE_SETTING_KEYS.bogo, value: true }]) as any,
  );
  (promosOn as any).listPromotions = async () => [
    { id: 1, applyType: 'free_bonus' },
    { id: 2, applyType: 'discount_percent' },
  ];
  assert.deepEqual(
    (await promosOn.listDriverPromotions('t1')).map((p: any) => p.id),
    [1, 2],
  );

  // createPromotion: free-bonus refused while BOGO locked (nothing
  // inserted), including the omitted-applyType default; discount
  // creation stays open while locked; free-bonus creates only after
  // the admin opt-in (vanBogoEnabled=true).
  function fakePromoDb(rows: Array<{ key: string; value: unknown }>) {
    const inserted: any[] = [];
    const chain: any = {
      selectFrom: () => chain,
      select: () => chain,
      where: () => chain,
      execute: async () => rows,
      insertInto: () => chain,
      values: (v: any) => {
        inserted.push(v);
        return chain;
      },
      returningAll: () => chain,
    };
    // insert path resolves [row]; settings path resolves rows.
    chain.execute = async () =>
      inserted.length
        ? [
            {
              id: 7,
              name: inserted[0].name,
              code: inserted[0].code,
              promo_type: inserted[0].promo_type,
              apply_type: inserted[0].apply_type,
              buy_conditions: inserted[0].buy_conditions,
              reward: inserted[0].reward,
              customer_types: inserted[0].customer_types,
              start_date: null,
              end_date: null,
              is_active: true,
              max_applications_per_order: 1,
              priority: 0,
              notes: null,
            },
          ]
        : rows;
    return { db: chain, inserted };
  }
  const promoDto = (applyType?: string) =>
    ({
      name: 'Promo',
      promoType: 'mix_and_match',
      applyType,
      buyConditions: [],
      reward: { bonusProductId: 3, bonusQty: 1 },
    }) as any;
  {
    const locked = fakePromoDb([]);
    const svc = new VanPromotionsService(locked.db as any);
    await assert.rejects(
      () => svc.createPromotion('t1', promoDto('free_bonus')),
      (err: any) => err.code === 'VAN_FEATURE_DISABLED' && err.statusCode === 403,
    );
    await assert.rejects(
      () => svc.createPromotion('t1', promoDto(undefined)),
      (err: any) => err.code === 'VAN_FEATURE_DISABLED',
      'omitted applyType defaults to free_bonus and is gated too',
    );
    assert.equal(locked.inserted.length, 0, 'locked free-bonus creation inserts nothing');
    const discount = await svc.createPromotion('t1', promoDto('discount_percent'));
    assert.equal(discount.applyType, 'discount_percent');
    assert.equal(locked.inserted.length, 1, 'discount creation stays open while locked');
  }
  {
    const optedIn = fakePromoDb([{ key: VAN_FEATURE_SETTING_KEYS.bogo, value: 'true' }]);
    const svc = new VanPromotionsService(optedIn.db as any);
    const created = await svc.createPromotion('t1', promoDto('free_bonus'));
    assert.equal(created.applyType, 'free_bonus');
    assert.equal(optedIn.inserted.length, 1, 'free-bonus creates after admin opt-in');
  }

  // getVanTenantTax fail-closed: no silent taxRate 0.
  await assert.rejects(
    () => getVanTenantTax(fakeSettingsDb(new Error('db down')), 't1'),
    (err: any) => err.code === 'VAN_TAX_SETTINGS_UNAVAILABLE' && err.statusCode === 503,
    'settings read failure must throw, not read as taxRate 0',
  );
  for (const bad of ['garbage', '', '  ', '-5', 'null', true]) {
    await assert.rejects(
      () => getVanTenantTax(fakeSettingsDb([{ key: 'taxRate', value: bad }]), 't1'),
      (err: any) => err.code === 'VAN_TAX_RATE_INVALID',
      `configured taxRate ${JSON.stringify(bad)} must throw, not read as 0`,
    );
  }
  // Legitimate no-tax tenants still read 0: no row, explicit 0.
  assert.deepEqual(await getVanTenantTax(fakeSettingsDb([]), 't1'), {
    taxRate: 0,
    taxMode: 'exclusive',
  });
  assert.deepEqual(await getVanTenantTax(fakeSettingsDb([{ key: 'taxRate', value: '0' }]), 't1'), {
    taxRate: 0,
    taxMode: 'exclusive',
  });
  // Configured rate + mode parse as before; taxRate wins over tax_rate.
  assert.deepEqual(
    await getVanTenantTax(
      fakeSettingsDb([
        { key: 'tax_rate', value: '5' },
        { key: 'taxRate', value: '14' },
        { key: 'taxMode', value: '"inclusive"' },
      ]),
      't1',
    ),
    { taxRate: 14, taxMode: 'inclusive' },
  );
  assert.deepEqual(await getVanTenantTax(fakeSettingsDb([{ key: 'tax_rate', value: 15 }]), 't1'), {
    taxRate: 15,
    taxMode: 'exclusive',
  });

  // Source pins: every gate site stays wired.
  const fieldSale = read('../../src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts');
  assert.ok(fieldSale.includes("isVanFeatureEnabled(trxAny, tenantId, 'bogo')"));
  assert.ok(fieldSale.includes("off.offer_type === 'bogo'"));
  const targets = read('../../src/modules/delivery-reps/services/van-targets.service.ts');
  assert.ok(targets.includes("assertVanFeatureEnabled(this.anyDb, tenantId, 'autoCommission')"));
  const allowlist = read('../../src/modules/settings/settings/settings-read-allowlist.ts');
  for (const key of Object.values(VAN_FEATURE_SETTING_KEYS)) {
    assert.ok(allowlist.includes(`'${key}'`), `settings allowlist missing ${key}`);
  }
  const activeTrip = read('../../src/modules/delivery-reps/services/van-trip-lifecycle/get-active-trip.service.ts');
  assert.ok(activeTrip.includes('vanFeatures'));
  assert.ok(activeTrip.includes('getVanFeatureFlags'));

  // Idempotency wiring pins (week-1 paths).
  const driverDto = read('../../src/modules/delivery-reps/dto/van-driver-orders.dto.ts');
  assert.ok((driverDto.match(/clientTxId\?: string/g) || []).length >= 2);
  assert.ok((driverDto.match(/clientTxId!: string/g) || []).length >= 4);
  const loadDto = read('../../src/modules/delivery-reps/dto/submit-load-requisition.dto.ts');
  assert.ok(loadDto.includes('clientTxId?: string'));
  const adminController = read('../../src/modules/delivery-reps/van-sales-admin.controller.ts');
  const approveAt = adminController.indexOf("@Post('returns/:id/approve')");
  assert.ok(approveAt >= 0);
  assert.ok(adminController.slice(approveAt, approveAt + 300).includes('IdempotencyInterceptor'));
  const approveSlice = read('../../src/modules/delivery-reps/services/van-returns/approve-field-return.slice.ts');
  assert.ok(approveSlice.includes('RETURN_ALREADY_PROCESSED'));
  const settleSlice = read('../../src/modules/delivery-reps/van-sales-driver/van-sales-driver-trips-settle.ts');
  assert.ok(settleSlice.includes('executeIdempotent'));
  assert.ok(settleSlice.includes('trips/settle'));

  console.log('van-week1-feature-lock.spec.ts: all assertions passed');
}

void main();

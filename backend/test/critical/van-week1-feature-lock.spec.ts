/*
 * Week-1 van feature lock + PIN/idempotency pins.
 *
 * Pre-Sales (booking + delivery), BOGO free-bonus and automatic
 * commission payout default OFF for a new van client: a missing
 * settings row reads as off, only an explicit admin true enables.
 * Driven here: the flag helper against a fake settings queryable
 * (missing / false / garbage / true / read failure), the Pre-Sales
 * facade refusing create/deliver while locked, and the promotions
 * service hiding free-bonus from the driver while locked. Source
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
    () => preSales.createPreSalesOrder(1, 't1', 'a1', {} as any),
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
  assert.ok((driverDto.match(/clientTxId\?: string/g) || []).length >= 3);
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

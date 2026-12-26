import { describe, expect, it } from 'vitest';
import { buildSettingsUpdatePayload } from '@/features/settings/contracts';
import { dropUnchangedVanSettings } from '@/features/settings/lib/van-settings-changes';
import type { AppSettings } from '@/types/domain';

const stored = {
  storeName: 'متجر',
  phone: '0100',
  currency: 'EGP',
  vanSalesModuleEnabled: true,
  vanBogoEnabled: false,
  vanPreSalesEnabled: false,
  vanBlindCountMode: true,
  vanBlindCashMode: true,
  vanSettlementBlindMode: true,
  vanRepDiscountCapPercent: 7,
} as unknown as AppSettings;

const send = (current: AppSettings | undefined, values: Record<string, unknown>) =>
  dropUnchangedVanSettings(
    buildSettingsUpdatePayload(current, values).settings,
    buildSettingsUpdatePayload(current, {}).settings,
  );

const vanKeys = (payload: Record<string, unknown>) =>
  Object.keys(payload)
    .filter((key) => key.startsWith('van') || key.startsWith('cashDiscount'))
    .sort();

describe('dropUnchangedVanSettings', () => {
  it('sends no van key but the module switch when only the phone changed', () => {
    const payload = send(stored, { phone: '0111' });
    expect(vanKeys(payload)).toEqual(['vanSalesModuleEnabled']);
    expect(payload.phone).toBe('0111');
  });

  it('sends an edited discount cap alone', () => {
    const payload = send(stored, { vanRepDiscountCapPercent: 12 });
    expect(vanKeys(payload)).toEqual(['vanRepDiscountCapPercent', 'vanSalesModuleEnabled']);
    expect(payload.vanRepDiscountCapPercent).toBe(12);
  });

  it('sends the three blind keys together when one changed', () => {
    const payload = send(stored, { vanBlindCountMode: false, vanBlindCashMode: true });
    expect(payload).toMatchObject({ vanBlindCountMode: false, vanBlindCashMode: true, vanSettlementBlindMode: true });
  });

  it('does not send an unstored key holding its default', () => {
    const payload = send(stored, { vanShowRepTargets: true, cashDiscountPercent: 0, vanPrintShowWarehouse: true });
    expect(vanKeys(payload)).toEqual(['vanSalesModuleEnabled']);
  });

  it('works with no stored settings', () => {
    expect(vanKeys(send(undefined, { vanRepDiscountCapPercent: 9 }))).toEqual([
      'vanRepDiscountCapPercent',
      'vanSalesModuleEnabled',
    ]);
  });

  it('keeps every other setting, changed or not', () => {
    const payload = send(stored, {});
    expect(payload).toMatchObject({ storeName: 'متجر', phone: '0100' });
  });
});

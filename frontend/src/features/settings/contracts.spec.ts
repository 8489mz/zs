/* INV-INSTAPAY-FIELD: the Z-Pay form never loaded the saved InstaPay IPA
 * back into the form (SettingsMainForm reset() mapped every field by hand
 * and omitted all seven Z-Pay fields), so a saved IPA rendered empty after
 * reload and the next save overwrote it with the schema default. These
 * specs pin buildZPayFormValues (the load-back mapping) and its round-trip
 * through buildSettingsUpdatePayload (the save path). */
import { describe, it, expect } from 'vitest';
import type { AppSettings } from '@/types/domain';
import { buildSettingsUpdatePayload, buildZPayFormValues } from './contracts';
import { TRANSFER_PLACEHOLDER_NUMBERS } from '@/lib/payment-qr';

const PLACEHOLDER = TRANSFER_PLACEHOLDER_NUMBERS[0];

const savedZPay = {
  storeName: 'My Store',
  instapayAddress: 'ahmed@instapay',
  walletNumber: '01012345678',
  walletProviderName: 'Orange Cash',
  paymentLinkBaseUrl: 'https://pay.example/checkout',
  enableDynamicPaymentQr: false,
  printPaymentQrOnReceipt: true,
  taxComplianceMode: 'optional_eta',
} as AppSettings;

describe('buildZPayFormValues', () => {
  it('loads a saved InstaPay IPA and the other Z-Pay fields back into the form', () => {
    const values = buildZPayFormValues(savedZPay);
    expect(values.instapayAddress).toBe('ahmed@instapay');
    expect(values.walletNumber).toBe('01012345678');
    expect(values.walletProviderName).toBe('Orange Cash');
    expect(values.paymentLinkBaseUrl).toBe('https://pay.example/checkout');
    expect(values.enableDynamicPaymentQr).toBe(false);
    expect(values.printPaymentQrOnReceipt).toBe(true);
    expect(values.taxComplianceMode).toBe('optional_eta');
  });

  it('prefills empty when no Z-Pay settings are saved yet (never a seeded number/provider)', () => {
    const values = buildZPayFormValues(undefined);
    expect(values.instapayAddress).toBe('');
    expect(values.walletNumber).toBe('');
    expect(values.walletProviderName).toBe('');
    expect(values.paymentLinkBaseUrl).toBe('');
    expect(values.enableDynamicPaymentQr).toBe(true);
    expect(values.printPaymentQrOnReceipt).toBe(false);
    expect(values.taxComplianceMode).toBe('disabled');
  });

  it('prefills empty when the saved IPA is empty or blank', () => {
    expect(buildZPayFormValues({ storeName: 'My Store', instapayAddress: '' } as AppSettings).instapayAddress).toBe('');
    expect(
      buildZPayFormValues({ storeName: 'My Store', instapayAddress: '   ' } as AppSettings).instapayAddress,
    ).toBe('');
  });

  it('prefills empty for a stored legacy placeholder (local and +20 forms) and its seeded provider', () => {
    const values = buildZPayFormValues({
      storeName: 'My Store',
      instapayAddress: PLACEHOLDER,
      walletNumber: `+20${PLACEHOLDER.slice(1)}`,
      walletProviderName: 'فودافون كاش',
    } as AppSettings);
    expect(values.instapayAddress).toBe('');
    expect(values.walletNumber).toBe('');
    expect(values.walletProviderName).toBe('');
  });

  it('keeps the seeded provider name when a genuine wallet number is saved with it', () => {
    const values = buildZPayFormValues({
      storeName: 'My Store',
      walletNumber: '01012345678',
      walletProviderName: 'فودافون كاش',
    } as AppSettings);
    expect(values.walletNumber).toBe('01012345678');
    expect(values.walletProviderName).toBe('فودافون كاش');
  });

  it('trims a saved IPA and rejects an unknown tax compliance mode', () => {
    const values = buildZPayFormValues({
      storeName: 'My Store',
      instapayAddress: '  ahmed@instapay  ',
      taxComplianceMode: 'bogus',
    } as AppSettings);
    expect(values.instapayAddress).toBe('ahmed@instapay');
    expect(values.taxComplianceMode).toBe('disabled');
  });

  it('returns exactly the seven Z-Pay fields', () => {
    expect(Object.keys(buildZPayFormValues(savedZPay)).sort()).toEqual([
      'enableDynamicPaymentQr',
      'instapayAddress',
      'paymentLinkBaseUrl',
      'printPaymentQrOnReceipt',
      'taxComplianceMode',
      'walletNumber',
      'walletProviderName',
    ]);
  });
});

describe('Z-Pay save round-trip', () => {
  it('saving a form that carries the IPA keeps it and the other fields', () => {
    const values = { ...buildZPayFormValues(savedZPay), storeName: 'My Store' };
    const { settings } = buildSettingsUpdatePayload(savedZPay, values);
    expect(settings.instapayAddress).toBe('ahmed@instapay');
    expect(settings.walletNumber).toBe('01012345678');
    expect(settings.walletProviderName).toBe('Orange Cash');
    expect(settings.paymentLinkBaseUrl).toBe('https://pay.example/checkout');
    expect(settings.enableDynamicPaymentQr).toBe(false);
    expect(settings.printPaymentQrOnReceipt).toBe(true);
    expect(settings.taxComplianceMode).toBe('optional_eta');
  });

  it('saving a new IPA overwrites the previously saved one', () => {
    const { settings } = buildSettingsUpdatePayload(savedZPay, {
      instapayAddress: 'newname@instapay',
      storeName: 'My Store',
    });
    expect(settings.instapayAddress).toBe('newname@instapay');
    expect(settings.walletNumber).toBe('01012345678');
  });

  it('saving without an IPA does not clobber the saved one or the other fields', () => {
    const { settings } = buildSettingsUpdatePayload(savedZPay, {
      storeName: 'My Store',
    });
    expect(settings.instapayAddress).toBe('ahmed@instapay');
    expect(settings.walletNumber).toBe('01012345678');
    expect(settings.walletProviderName).toBe('Orange Cash');
  });

  it('saving empty transfer fields saves empty, never a seeded number/provider', () => {
    const { settings } = buildSettingsUpdatePayload(undefined, {
      storeName: 'My Store',
      instapayAddress: '',
      walletNumber: '',
      walletProviderName: '',
    });
    expect(settings.instapayAddress).toBe('');
    expect(settings.walletNumber).toBe('');
    expect(settings.walletProviderName).toBe('');
  });

  it('clearing a genuine saved number/provider saves empty', () => {
    const { settings } = buildSettingsUpdatePayload(savedZPay, {
      storeName: 'My Store',
      instapayAddress: '',
      walletNumber: '',
      walletProviderName: '',
    });
    expect(settings.instapayAddress).toBe('');
    expect(settings.walletNumber).toBe('');
    expect(settings.walletProviderName).toBe('');
  });

  it('a stored legacy placeholder cleans to empty on the next save, edited or not', () => {
    const stored = {
      storeName: 'My Store',
      instapayAddress: PLACEHOLDER,
      walletNumber: PLACEHOLDER,
      walletProviderName: 'فودافون كاش',
    } as AppSettings;
    const untouched = buildSettingsUpdatePayload(stored, {
      storeName: 'My Store',
    }).settings;
    expect(untouched.instapayAddress).toBe('');
    expect(untouched.walletNumber).toBe('');
    expect(untouched.walletProviderName).toBe('');
    const resent = buildSettingsUpdatePayload(stored, {
      storeName: 'My Store',
      instapayAddress: PLACEHOLDER,
      walletNumber: `0020${PLACEHOLDER.slice(1)}`,
      walletProviderName: 'فودافون كاش',
    }).settings;
    expect(resent.instapayAddress).toBe('');
    expect(resent.walletNumber).toBe('');
    expect(resent.walletProviderName).toBe('');
  });
});

describe('Blind settlement and cash discount save round-trip', () => {
  it('saving edited blind mode and cash discount keeps the edited values', () => {
    const current = {
      ...savedZPay,
      vanSettlementBlindMode: false,
      cashDiscountPercent: 0,
    } as AppSettings;
    const { settings } = buildSettingsUpdatePayload(current, {
      storeName: 'My Store',
      vanSettlementBlindMode: true,
      cashDiscountPercent: 7,
    });
    expect(settings.vanSettlementBlindMode).toBe(true);
    expect(settings.cashDiscountPercent).toBe(7);
  });

  it('saving them back off keeps the edited off values', () => {
    const current = {
      ...savedZPay,
      vanSettlementBlindMode: true,
      cashDiscountPercent: 7,
    } as AppSettings;
    const { settings } = buildSettingsUpdatePayload(current, {
      storeName: 'My Store',
      vanSettlementBlindMode: false,
      cashDiscountPercent: 0,
    });
    expect(settings.vanSettlementBlindMode).toBe(false);
    expect(settings.cashDiscountPercent).toBe(0);
  });

  it('saving without them preserves the stored values', () => {
    const current = {
      ...savedZPay,
      vanSettlementBlindMode: true,
      cashDiscountPercent: 7,
    } as AppSettings;
    const { settings } = buildSettingsUpdatePayload(current, {
      storeName: 'My Store',
    });
    expect(settings.vanSettlementBlindMode).toBe(true);
    expect(settings.cashDiscountPercent).toBe(7);
  });

  it('defaults hide OFF (visible) and cash discount 0 when nothing is saved yet', () => {
    const { settings } = buildSettingsUpdatePayload(savedZPay, {
      storeName: 'My Store',
    });
    expect(settings.vanSettlementBlindMode).toBe(false);
    expect(settings.vanBlindCountMode).toBe(false);
    expect(settings.vanBlindCashMode).toBe(false);
    expect(settings.vanShowRepTargets).toBe(true);
    expect(settings.cashDiscountPercent).toBe(0);
  });

  it('edited blind count/cash/target keys travel in the payload', () => {
    const current = {
      ...savedZPay,
      vanBlindCountMode: true,
      vanBlindCashMode: true,
      vanShowRepTargets: true,
    } as AppSettings;
    const { settings } = buildSettingsUpdatePayload(current, {
      storeName: 'My Store',
      vanBlindCountMode: false,
      vanBlindCashMode: false,
      vanShowRepTargets: false,
    });
    expect(settings.vanBlindCountMode).toBe(false);
    expect(settings.vanBlindCashMode).toBe(false);
    expect(settings.vanShowRepTargets).toBe(false);
    expect(settings.vanSettlementBlindMode).toBe(false);
    const untouched = buildSettingsUpdatePayload({ ...current, vanBlindCountMode: false } as AppSettings, {
      storeName: 'My Store',
    }).settings;
    expect(untouched.vanBlindCountMode).toBe(false);
    expect(untouched.vanBlindCashMode).toBe(true);
  });

  it('passes an out-of-range cash discount through unclamped for the schema/server to refuse', () => {
    const { settings } = buildSettingsUpdatePayload(savedZPay, {
      storeName: 'My Store',
      cashDiscountPercent: 150,
    });
    expect(settings.cashDiscountPercent).toBe(150);
  });
});

describe('Rep discount cap save round-trip (INV-VAN-REP-DISCOUNT-CAP-RANGE)', () => {
  it('saving a form that carries an edited cap keeps the edited value', () => {
    const current = {
      ...savedZPay,
      vanRepDiscountCapPercent: 5,
    } as AppSettings;
    const { settings } = buildSettingsUpdatePayload(current, {
      vanRepDiscountCapPercent: 8,
      storeName: 'My Store',
    });
    expect(settings.vanRepDiscountCapPercent).toBe(8);
  });

  it('saving a new cap overwrites the previously saved one', () => {
    const current = {
      ...savedZPay,
      vanRepDiscountCapPercent: 100,
    } as AppSettings;
    const { settings } = buildSettingsUpdatePayload(current, {
      vanRepDiscountCapPercent: 5,
      storeName: 'My Store',
    });
    expect(settings.vanRepDiscountCapPercent).toBe(5);
  });

  it('saving without a cap does not clobber the saved one', () => {
    const current = {
      ...savedZPay,
      vanRepDiscountCapPercent: 5,
    } as AppSettings;
    const { settings } = buildSettingsUpdatePayload(current, {
      storeName: 'My Store',
    });
    expect(settings.vanRepDiscountCapPercent).toBe(5);
  });

  it('falls back to the default cap when nothing is saved yet', () => {
    const { settings } = buildSettingsUpdatePayload(savedZPay, {
      storeName: 'My Store',
    });
    expect(settings.vanRepDiscountCapPercent).toBe(5);
  });
});

describe('Display surface theme save round-trip', () => {
  it('saves an edited tenant default surface theme', () => {
    const current = {
      ...savedZPay,
      displaySurfaceTheme: 'standard',
    } as AppSettings;
    const { settings } = buildSettingsUpdatePayload(current, {
      storeName: 'My Store',
      displaySurfaceTheme: 'high-contrast',
    });
    expect(settings.displaySurfaceTheme).toBe('high-contrast');
  });

  it('preserves saved displaySurfaceTheme when saving unrelated settings', () => {
    const current = {
      ...savedZPay,
      displaySurfaceTheme: 'warm-paper',
    } as AppSettings;
    const { settings } = buildSettingsUpdatePayload(current, {
      storeName: 'My Store',
    });
    expect(settings.displaySurfaceTheme).toBe('warm-paper');
  });

  it('falls back to standard for missing or invalid surface theme values', () => {
    const { settings } = buildSettingsUpdatePayload(savedZPay, {
      storeName: 'My Store',
      displaySurfaceTheme: 'invalid-theme',
    });
    expect(settings.displaySurfaceTheme).toBe('standard');
  });
});

describe('POS duplicate barcode scan mode & receipt merge save round-trip', () => {
  it('defaults to merge mode and unmerged printed receipts when unset', () => {
    const { settings } = buildSettingsUpdatePayload(savedZPay, {
      storeName: 'My Store',
    });
    expect(settings.posDuplicateScanMode).toBe('merge');
    expect(settings.printMergeIdenticalReceiptItems).toBe(false);
  });

  it('saves separate_line mode and receipt item consolidation when enabled', () => {
    const { settings } = buildSettingsUpdatePayload(savedZPay, {
      storeName: 'My Store',
      posDuplicateScanMode: 'separate_line',
      printMergeIdenticalReceiptItems: true,
    });
    expect(settings.posDuplicateScanMode).toBe('separate_line');
    expect(settings.printMergeIdenticalReceiptItems).toBe(true);
  });

  it('preserves saved duplicate scan settings when saving unrelated fields', () => {
    const current = {
      ...savedZPay,
      posDuplicateScanMode: 'separate_line',
      printMergeIdenticalReceiptItems: true,
    } as AppSettings;
    const { settings } = buildSettingsUpdatePayload(current, {
      storeName: 'My Store',
    });
    expect(settings.posDuplicateScanMode).toBe('separate_line');
    expect(settings.printMergeIdenticalReceiptItems).toBe(true);
  });
});

/* Saving settings on one PC must not replace the printer this PC already chose
 * unless that printer setting was actually changed. */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  resolveElectronPrinter,
  saveWorkstationPrinterPreference,
  syncWorkstationPrintersFromSettings,
} from './printer-preferences';

const tenant = { posElectronCashierPrinter: 'Printer-A', posElectronKitchenPrinter: 'Kitchen-A' };

describe('electron printer preferences after saving settings', () => {
  beforeEach(() => localStorage.clear());

  it('keeps this PC choice when the save did not change the printer', () => {
    saveWorkstationPrinterPreference('electron', 'cashier', 'Printer-B');
    syncWorkstationPrintersFromSettings({ ...tenant }, tenant);
    expect(resolveElectronPrinter('cashier', tenant)).toBe('Printer-B');
  });

  it('applies a printer that was changed in this save', () => {
    saveWorkstationPrinterPreference('electron', 'cashier', 'Printer-B');
    syncWorkstationPrintersFromSettings({ ...tenant, posElectronCashierPrinter: 'Printer-C' }, tenant);
    expect(resolveElectronPrinter('cashier', tenant)).toBe('Printer-C');
  });

  it('records the saved printer on a PC that had no choice yet', () => {
    syncWorkstationPrintersFromSettings({ ...tenant }, tenant);
    expect(resolveElectronPrinter('kitchen', {})).toBe('Kitchen-A');
  });
});

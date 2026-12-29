import { describe, expect, it } from 'vitest';
import {
  mapPrinterError,
  PRINTER_NOT_CONNECTED_MESSAGE,
} from './printer-error.util';

describe('INV-VAN-PRINTER-ERROR-ARABIC', () => {
  it.each([
    'Broken pipe',
    'java.io.IOException: Broken pipe',
    'socket closed',
    'Bluetooth adapter not enabled',
    'GATT operation failed',
    'printer-not-connected',
    new Error('Connection refused'),
    '',
    undefined,
  ])('maps %s to the Arabic not-connected message', (raw) => {
    expect(mapPrinterError(raw)).toBe(PRINTER_NOT_CONNECTED_MESSAGE);
  });

  it('never surfaces unknown English', () => {
    expect(mapPrinterError('weird failure 42')).toBe('تعذرت الطباعة، يرجى إعادة المحاولة');
  });

  it('passes Arabic through', () => {
    expect(mapPrinterError('انقطعت الطباعة')).toBe('انقطعت الطباعة');
  });
});

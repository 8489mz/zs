import type { AppSettings } from '@/types/domain';

/**
 * The older kitchen auto-print switch (kitchen printer enabled + automatic).
 * It stands down whenever the posted-sale switch owns the ticket, so one sale
 * never prints two.
 */
export function legacyKitchenAutoPrint(settings?: Partial<AppSettings> | null): boolean {
  return Boolean(
    settings?.posKitchenPrinterEnabled && settings?.posKitchenPrinterAuto && !settings?.posAutoPrintKitchenReceipt,
  );
}

import { useEffect } from 'react';
import { getPostSalePrintMode } from '@/features/pos/components/pos-workspace/posWorkspace.helpers';
import { HardwareBridgeClient } from '@/features/pos/lib/hardware-bridge-client';
import { warmReceiptLogoDataUri } from '@/lib/pos-printing/logo-cache';
import { resolveBridgePrinter, resolveEffectiveReceiptWidthMm } from '@/lib/printer-preferences';

/**
 * Keep the local Hardware Bridge awake (/events SSE), hydrate machine-local
 * printer assignments even on fresh browsers/Incognito, and pre-verify target
 * Windows printer handles + viewport width on POS mount so the very first
 * receipt or barcode label prints with 0ms health-check or setup latency.
 */
export function usePosHardwareBridgeWarmup(settings: any): void {
  useEffect(() => {
    if (settings?.logoData) {
      warmReceiptLogoDataUri(settings.logoData);
    }
    const isElectronDesktop = typeof window !== 'undefined' && Boolean((window as any).electronPrinter);
    if (isElectronDesktop) return;

    let cancelled = false;
    let disconnect: (() => void) | undefined;

    const activateBridge = (extraPrinters: string[] = []) => {
      if (cancelled) return;
      const cashierPrinter = resolveBridgePrinter('cashier', settings);
      const docPrinter = resolveBridgePrinter('document', settings);
      const barcodePrinter = resolveBridgePrinter('barcode', settings);
      const configuredPrinters = Array.from(
        new Set([...extraPrinters, cashierPrinter, docPrinter, barcodePrinter].filter((p): p is string => Boolean(p))),
      );
      if (configuredPrinters.length === 0) return;
      if (!disconnect) {
        disconnect = HardwareBridgeClient.connectKeepAlive?.();
      }
      if (typeof HardwareBridgeClient.isAvailable === 'function') {
        void HardwareBridgeClient.isAvailable().catch(() => undefined);
      }
      HardwareBridgeClient.warmPrinters?.({
        printers: configuredPrinters,
        pageSize: getPostSalePrintMode(settings || null) === 'a4' ? 'A4' : 'receipt',
        receiptWidthMm: resolveEffectiveReceiptWidthMm(settings),
      });
    };

    activateBridge();
    if (typeof HardwareBridgeClient.hydrateLocalPrinterConfig === 'function') {
      void HardwareBridgeClient.hydrateLocalPrinterConfig(true)
        .then((res) => {
          if (cancelled || !res?.success || !res.printers) return;
          activateBridge([res.printers.cashier, res.printers.document, res.printers.barcode]);
        })
        .catch(() => undefined);
    }

    return () => {
      cancelled = true;
      disconnect?.();
    };
  }, [settings]);
}

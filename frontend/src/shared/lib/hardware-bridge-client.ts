/**
 * Z-Systems Hardware Bridge Client
 * Communicates with local background service on 127.0.0.1:18181.
 * Enables Cloud SaaS Web POS to communicate directly with local ECR terminals,
 * ESC/POS thermal printers, and cash drawers.
 */

import {
  setBridgeMachinePrinterConfig,
  type BridgePrinterRole,
  type BridgeReceiptWidthOverride,
} from '@/lib/printer-preferences';

const BRIDGE_BASE_URL = 'http://127.0.0.1:18181';

export type { BridgePrinterRole, BridgeReceiptWidthOverride };

export interface BridgeLocalPrintersConfig {
  configured?: boolean;
  cashier: string;
  barcode: string;
  document: string;
  receiptWidthMm: BridgeReceiptWidthOverride;
}

export interface BridgePrinterConfigResponse {
  success: boolean;
  supported?: boolean;
  version?: string;
  deviceId?: string;
  machineName?: string;
  printers?: BridgeLocalPrintersConfig;
  error?: string;
}

export interface BridgeHealth {
  status: 'ONLINE' | 'OFFLINE';
  version?: string;
  name?: string;
  uptimeSec?: number;
  deviceId?: string;
  machineName?: string;
  supportsLocalPrinterConfig?: boolean;
  printers?: BridgeLocalPrintersConfig;
}

export interface BridgeChargeRequest {
  ip: string;
  port?: number;
  provider?: string;
  amount: number;
  currency?: string;
  referenceId?: string;
  pairingKey?: string;
  terminalTid?: string;
}

export interface BridgeChargeResponse {
  success: boolean;
  status: 'approved' | 'declined' | 'cancelled' | 'error';
  authCode?: string;
  rrn?: string;
  cardScheme?: string;
  cardLastFour?: string;
  amount?: number;
  currency?: string;
  code?: string;
  message?: string;
  raw?: any;
}

export interface BridgeWindowsPrintRequest {
  html: string;
  deviceName?: string;
  role?: BridgePrinterRole;
  pageSize?: 'A4' | 'receipt' | 'auto';
  receiptWidthMm?: number;
  pageSizeMm?: { widthMm: number; heightMm: number };
}

export interface BridgeWindowsPrintResponse {
  success: boolean;
  printer?: string;
  error?: string;
}

export interface BridgePrinterListResponse {
  success: boolean;
  printers?: string[];
  error?: string;
}

export interface BridgeWarmPrintersRequest {
  printers?: string[];
  deviceName?: string;
  role?: BridgePrinterRole;
  pageSize?: 'A4' | 'receipt' | 'auto';
  receiptWidthMm?: number;
}

export class HardwareBridgeClient {
  private static cachedOnline: boolean | null = null;
  private static lastCheckTime = 0;
  private static inFlightCheck: Promise<boolean> | null = null;
  private static inFlightConfig: Promise<BridgePrinterConfigResponse> | null = null;
  private static hydratedOnce = false;
  private static readonly CHECK_INTERVAL_MS = 60_000;
  private static keepAliveSource: EventSource | null = null;
  private static keepAliveSubscribers = 0;

  private static syncMachinePrinterConfigFromPayload(data: any): BridgeLocalPrintersConfig | undefined {
    if (!data || typeof data !== 'object') return undefined;
    const rawPrinters = data.printers;
    const supported = data.supportsLocalPrinterConfig === true || data.supported === true || Boolean(rawPrinters && typeof rawPrinters === 'object');
    if (!supported || !rawPrinters || typeof rawPrinters !== 'object') return undefined;

    const rawWidth = Number(rawPrinters.receiptWidthMm);
    const receiptWidthMm: BridgeReceiptWidthOverride = rawWidth === 58 ? 58 : rawWidth === 80 ? 80 : 0;
    const normalized: BridgeLocalPrintersConfig = {
      configured:
        typeof rawPrinters.configured === 'boolean'
          ? rawPrinters.configured
          : Boolean(
              String(rawPrinters.cashier || '').trim() ||
              String(rawPrinters.barcode || '').trim() ||
              String(rawPrinters.document || '').trim() ||
              receiptWidthMm > 0,
            ),
      cashier: String(rawPrinters.cashier || '').trim(),
      barcode: String(rawPrinters.barcode || '').trim(),
      document: String(rawPrinters.document || '').trim(),
      receiptWidthMm,
    };
    setBridgeMachinePrinterConfig({
      supported: true,
      configured: Boolean(normalized.configured),
      deviceId: String(data.deviceId || '').trim(),
      machineName: String(data.machineName || '').trim(),
      version: data.version ? String(data.version).trim() : undefined,
      printers: {
        cashier: normalized.cashier,
        barcode: normalized.barcode,
        document: normalized.document,
        receiptWidthMm: normalized.receiptWidthMm,
      },
    });
    return normalized;
  }

  /**
   * Maintains a persistent SSE stream (/events) to 127.0.0.1:18181 while POS is mounted.
   * Keeps the local bridge process & loopback TCP stack awake in RAM and continuously
   * refreshes cachedOnline so isAvailable() resolves in 0ms on checkout.
   */
  static connectKeepAlive(): () => void {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
      return () => {};
    }
    this.keepAliveSubscribers += 1;
    if (!this.keepAliveSource) {
      try {
        const es = new EventSource(`${BRIDGE_BASE_URL}/events`);
        es.onopen = () => {
          this.cachedOnline = true;
          this.lastCheckTime = Date.now();
        };
        es.onmessage = (event) => {
          this.cachedOnline = true;
          this.lastCheckTime = Date.now();
          try {
            const parsed = JSON.parse(String(event?.data || ''));
            if (parsed?.type === 'printer_config_updated') {
              this.syncMachinePrinterConfigFromPayload(parsed.data || parsed);
            }
          } catch {
            // ignore non-JSON or unrelated SSE frames
          }
        };
        es.onerror = () => {
          // Only mark offline if we had not just verified online; EventSource auto-reconnects.
          this.cachedOnline = false;
          this.lastCheckTime = Date.now();
        };
        this.keepAliveSource = es;
      } catch {
        this.keepAliveSource = null;
      }
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.keepAliveSubscribers = Math.max(0, this.keepAliveSubscribers - 1);
      if (this.keepAliveSubscribers === 0 && this.keepAliveSource) {
        try {
          this.keepAliveSource.close();
        } catch {
          // ignore
        }
        this.keepAliveSource = null;
      }
    };
  }

  /**
   * Pre-warms target printer driver handles (winspool.drv OpenPrinter) and stages
   * the bridge's hidden WebBrowser viewport width in parallel BEFORE or DURING
   * POST /api/sales so the subsequent printWindows() call hits 0ms setup overhead.
   */
  static warmPrinters(request: BridgeWarmPrintersRequest): void {
    try {
      const bodyStr = JSON.stringify(request);
      void fetch(`${BRIDGE_BASE_URL}/api/printer/warm`, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        keepalive: bodyStr.length < 60_000,
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: bodyStr,
        signal: AbortSignal.timeout(1500),
      })
        .then((res) => {
          if (res.ok) {
            this.cachedOnline = true;
            this.lastCheckTime = Date.now();
          }
        })
        .catch(() => {
          // Silent background pre-warm; never blocks checkout
        });
    } catch {
      // ignore
    }
  }

  /**
   * Fast probe to verify if local bridge is running on 127.0.0.1:18181.
   * Loopback responds in <2ms when online; short 450ms timeout avoids stalling
   * fallback browser printing when the bridge is not running.
   */
  static async isAvailable(): Promise<boolean> {
    const now = Date.now();
    if (this.cachedOnline !== null && now - this.lastCheckTime < this.CHECK_INTERVAL_MS) {
      return this.cachedOnline;
    }
    if (this.inFlightCheck) {
      return this.inFlightCheck;
    }

    this.inFlightCheck = (async () => {
      try {
        const res = await fetch(`${BRIDGE_BASE_URL}/health`, {
          method: 'GET',
          mode: 'cors',
          credentials: 'omit',
          signal: AbortSignal.timeout(450),
        });
        const data = await res.json();
        const online = res.ok && data?.status === 'ONLINE';
        this.cachedOnline = online;
        this.lastCheckTime = Date.now();
        if (online) {
          this.syncMachinePrinterConfigFromPayload(data);
        }
        return online;
      } catch {
        this.cachedOnline = false;
        this.lastCheckTime = Date.now();
        return false;
      } finally {
        this.inFlightCheck = null;
      }
    })();

    return this.inFlightCheck;
  }

  /**
   * Sync current tenant & server URL to local bridge so cloud relay automatically connects
   */
  static async syncTenant(tenantId: string, serverUrl?: string): Promise<boolean> {
    if (!tenantId) return false;
    try {
      const res = await fetch(`${BRIDGE_BASE_URL}/api/tenant/sync`, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenantId: String(tenantId).trim(),
          serverUrl: serverUrl || (typeof window !== 'undefined' ? window.location.origin : 'https://app.zsystemai.com'),
        }),
        signal: AbortSignal.timeout(2500),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Get health status details
   */
  static async getHealth(): Promise<BridgeHealth> {
    try {
      const res = await fetch(`${BRIDGE_BASE_URL}/health`, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const data = await res.json();
        this.cachedOnline = data?.status === 'ONLINE';
        this.lastCheckTime = Date.now();
        if (data?.status === 'ONLINE') {
          this.syncMachinePrinterConfigFromPayload(data);
        }
        return { status: 'ONLINE', ...data };
      }
      return { status: 'OFFLINE' };
    } catch {
      return { status: 'OFFLINE' };
    }
  }

  /**
   * Dispatch payment charge to local ECR terminal via bridge
   */
  static async chargeTerminal(request: BridgeChargeRequest): Promise<BridgeChargeResponse> {
    const res = await fetch(`${BRIDGE_BASE_URL}/api/ecr/charge`, {
      method: 'POST',
      mode: 'cors',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });

    if (!res.ok) {
      const errorJson = await res.json().catch(() => ({}));
      throw new Error(errorJson.message || `خطأ استجابة من جسر العتاد (كود ${res.status})`);
    }

    return res.json();
  }

  /**
   * Cancel active terminal charge via bridge
   */
  static async cancelTerminal(request: { ip: string; port?: number; provider?: string; referenceId?: string }): Promise<boolean> {
    try {
      const res = await fetch(`${BRIDGE_BASE_URL}/api/ecr/cancel`, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(4000),
      });
      const data = await res.json();
      return Boolean(data.success);
    } catch {
      return false;
    }
  }

  /**
   * Test physical connection to terminal via bridge
   */
  static async testTerminal(request: { ip: string; port?: number; provider?: string }) {
    const res = await fetch(`${BRIDGE_BASE_URL}/api/ecr/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    return res.json();
  }

  /**
   * Print raw receipt bytes via bridge to network thermal printer
   */
  static async printReceipt(request: { ip: string; port?: number; rawText?: string; rawBase64?: string; cut?: boolean; kickDrawer?: boolean }) {
    const res = await fetch(`${BRIDGE_BASE_URL}/api/printer/print`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    return res.json();
  }

  /**
   * Kick cash drawer via printer port
   */
  static async kickDrawer(request: { ip: string; port?: number }) {
    const res = await fetch(`${BRIDGE_BASE_URL}/api/printer/kick-drawer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    return res.json();
  }

  /**
   * Silent HTML print on a Windows printer via the local bridge
   * (POST /api/printer/print-windows). Never throws: any failure returns
   * { success: false } so the caller can fall back to the browser dialog.
   * The 65s timeout is longer than the bridge's own print timeout, so the
   * bridge always answers first and a slow print never double-prints.
   */
  static async printWindows(request: BridgeWindowsPrintRequest): Promise<BridgeWindowsPrintResponse> {
    try {
      const bodyStr = JSON.stringify(request);
      const res = await fetch(`${BRIDGE_BASE_URL}/api/printer/print-windows`, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        ...(bodyStr.length < 60_000 ? { keepalive: true } : {}),
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: bodyStr,
        signal: AbortSignal.timeout(65000),
      });
      this.cachedOnline = true;
      this.lastCheckTime = Date.now();
      const data = await res.json().catch(() => ({}));
      return { success: Boolean(res.ok && data?.success), printer: data?.printer, error: data?.error };
    } catch (err) {
      this.cachedOnline = false;
      this.lastCheckTime = Date.now();
      return { success: false, error: err instanceof Error ? err.message : 'تعذر الوصول إلى الجسر المحلي' };
    }
  }

  /**
   * Read machine-local printer assignments saved inside the local Hardware Bridge
   * (GET /api/printer/config). Returns { supported: false } cleanly for legacy v1.2 bridges.
   */
  static async getPrinterConfig(options?: { force?: boolean }): Promise<BridgePrinterConfigResponse> {
    if (!options?.force && this.inFlightConfig) {
      return this.inFlightConfig;
    }
    const task = (async (): Promise<BridgePrinterConfigResponse> => {
      try {
        const res = await fetch(`${BRIDGE_BASE_URL}/api/printer/config`, {
          method: 'GET',
          mode: 'cors',
          credentials: 'omit',
          signal: AbortSignal.timeout(1500),
        });
        if (res.status === 404) {
          // Bridge is online, but running legacy v1.2.0 without local printer config.
          this.cachedOnline = true;
          this.lastCheckTime = Date.now();
          setBridgeMachinePrinterConfig(null);
          return { success: false, supported: false, error: 'إصدار الجسر الحالي قديم ولا يدعم حفظ الطابعات محلياً لكل جهاز' };
        }
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.success) {
          this.cachedOnline = true;
          this.lastCheckTime = Date.now();
          const normalized = this.syncMachinePrinterConfigFromPayload(data);
          return {
            success: true,
            supported: true,
            version: data.version,
            deviceId: data.deviceId,
            machineName: data.machineName,
            printers: normalized,
          };
        }
        return { success: false, supported: false, error: data?.error };
      } catch (err) {
        return {
          success: false,
          supported: false,
          error: err instanceof Error ? err.message : 'تعذر الوصول إلى الجسر المحلي',
        };
      } finally {
        if (this.inFlightConfig === task) {
          this.inFlightConfig = null;
        }
      }
    })();
    this.inFlightConfig = task;
    return task;
  }

  /**
   * Save machine-local printer assignments inside the local Hardware Bridge
   * (POST /api/printer/config). Never touches shared tenant cloud settings.
   */
  static async savePrinterConfig(
    patch: Partial<Pick<BridgeLocalPrintersConfig, 'cashier' | 'barcode' | 'document' | 'receiptWidthMm'>>,
  ): Promise<BridgePrinterConfigResponse> {
    try {
      const res = await fetch(`${BRIDGE_BASE_URL}/api/printer/config`, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
        signal: AbortSignal.timeout(3000),
      });
      if (res.status === 404) {
        return { success: false, supported: false, error: 'يرجى تحديث أداة جسر Z-Systems إلى الإصدار 1.3.0 لحفظ الطابعات محلياً لكل جهاز' };
      }
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.success) {
        this.cachedOnline = true;
        this.lastCheckTime = Date.now();
        const normalized = this.syncMachinePrinterConfigFromPayload(data);
        return {
          success: true,
          supported: true,
          version: data.version,
          deviceId: data.deviceId,
          machineName: data.machineName,
          printers: normalized,
        };
      }
      return { success: false, supported: true, error: data?.error || 'تعذر حفظ إعدادات الطابعات في الجسر المحلي' };
    } catch (err) {
      return {
        success: false,
        supported: false,
        error: err instanceof Error ? err.message : 'تعذر الوصول إلى الجسر المحلي',
      };
    }
  }

  /**
   * Non-blocking one-time background hydration on Cloud SaaS web startup so even a fresh
   * browser profile (Edge, Incognito, cleared cache) knows this PC's bridge printers in <2ms.
   */
  static async hydrateLocalPrinterConfig(force = false): Promise<BridgePrinterConfigResponse | null> {
    if (typeof window === 'undefined' || Boolean((window as any).electronPrinter)) {
      return null;
    }
    if (this.hydratedOnce && !force) {
      return null;
    }
    this.hydratedOnce = true;
    return this.getPrinterConfig({ force });
  }

  /**
   * List the Windows printers installed on the bridge PC
   * (GET /api/printer/list). Never throws: any failure returns
   * { success: false } so the caller can offer free-text input instead.
   */
  static async listPrinters(): Promise<BridgePrinterListResponse> {
    try {
      const res = await fetch(`${BRIDGE_BASE_URL}/api/printer/list`, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        signal: AbortSignal.timeout(5000),
      });
      const data = await res.json().catch(() => ({}));
      return {
        success: Boolean(res.ok && data?.success),
        printers: Array.isArray(data?.printers) ? data.printers : undefined,
        error: data?.error,
      };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : 'تعذر الوصول إلى الجسر المحلي' };
    }
  }
}

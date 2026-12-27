import { useAuthStore } from '@/stores/auth-store';
import type { AppSettings } from '@/types/domain';

export type PrinterTransportMode = 'electron' | 'bridge';
export type PrinterRole = 'cashier' | 'barcode' | 'document' | 'kitchen';
export type BridgePrinterRole = Exclude<PrinterRole, 'kitchen'>;
export type BridgeReceiptWidthOverride = 0 | 58 | 80;

export interface BridgeMachinePrinterConfig {
  supported: boolean;
  configured: boolean;
  deviceId: string;
  machineName: string;
  version?: string;
  printers: {
    cashier: string;
    barcode: string;
    document: string;
    receiptWidthMm: BridgeReceiptWidthOverride;
  };
}

export const WORKSTATION_PRINTER_PREFS_KEY = 'z_erp_workstation_printer_prefs_v1';

let activeBridgeMachineConfig: BridgeMachinePrinterConfig | null = null;
const bridgeConfigSubscribers = new Set<(config: BridgeMachinePrinterConfig | null) => void>();

function normalizeReceiptWidthOverride(value: unknown): BridgeReceiptWidthOverride {
  const num = Number(value);
  if (num === 58) return 58;
  if (num === 80) return 80;
  return 0;
}

export function setBridgeMachinePrinterConfig(config: BridgeMachinePrinterConfig | null): void {
  if (!config) {
    activeBridgeMachineConfig = null;
  } else {
    activeBridgeMachineConfig = {
      supported: Boolean(config.supported),
      configured: Boolean(config.configured),
      deviceId: String(config.deviceId || '').trim(),
      machineName: String(config.machineName || '').trim(),
      version: config.version ? String(config.version).trim() : undefined,
      printers: {
        cashier: String(config.printers?.cashier || '').trim(),
        barcode: String(config.printers?.barcode || '').trim(),
        document: String(config.printers?.document || '').trim(),
        receiptWidthMm: normalizeReceiptWidthOverride(config.printers?.receiptWidthMm),
      },
    };
  }
  for (const listener of bridgeConfigSubscribers) {
    try {
      listener(activeBridgeMachineConfig);
    } catch {
      // ignore subscriber errors
    }
  }
}

export function getBridgeMachinePrinterConfig(): BridgeMachinePrinterConfig | null {
  return activeBridgeMachineConfig;
}

export function isBridgeMachinePrinterConfigActive(): boolean {
  return Boolean(activeBridgeMachineConfig?.supported);
}

export function subscribeBridgeMachinePrinterConfig(
  listener: (config: BridgeMachinePrinterConfig | null) => void,
): () => void {
  bridgeConfigSubscribers.add(listener);
  return () => {
    bridgeConfigSubscribers.delete(listener);
  };
}

export function resetBridgeMachinePrinterConfigForTests(): void {
  activeBridgeMachineConfig = null;
}

export function resolveEffectiveReceiptWidthMm(settings?: Partial<AppSettings> | null): 58 | 80 {
  if (activeBridgeMachineConfig?.supported) {
    const override = activeBridgeMachineConfig.printers.receiptWidthMm;
    if (override === 58 || override === 80) return override;
  }
  return Number(settings?.receiptWidthMm) === 58 ? 58 : 80;
}

type RolePrinterMap = Partial<Record<PrinterRole, string>>;

interface TenantPrinterPrefs {
  electron?: RolePrinterMap;
  bridge?: RolePrinterMap;
}

type StoredPrinterPrefsByTenant = Record<string, TenantPrinterPrefs>;

const ELECTRON_SETTING_KEY: Record<PrinterRole, keyof AppSettings> = {
  cashier: 'posElectronCashierPrinter',
  barcode: 'posElectronBarcodePrinter',
  document: 'posElectronDocumentPrinter',
  kitchen: 'posElectronKitchenPrinter',
};

const BRIDGE_SETTING_KEY: Record<Exclude<PrinterRole, 'kitchen'>, keyof AppSettings> = {
  cashier: 'posWindowsPrinterName',
  barcode: 'posWindowsBarcodePrinterName',
  document: 'posWindowsDocumentPrinterName',
};

function getCurrentTenantKey(): string {
  try {
    const tenant = useAuthStore.getState().tenant;
    const raw = String(tenant?.id || tenant?.slug || 'default').trim();
    return raw || 'default';
  } catch {
    return 'default';
  }
}

function readAllPrefs(): StoredPrinterPrefsByTenant {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(WORKSTATION_PRINTER_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeAllPrefs(all: StoredPrinterPrefsByTenant): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(WORKSTATION_PRINTER_PREFS_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

function readWorkstationPrinterEntry(
  mode: PrinterTransportMode,
  role: PrinterRole,
): { hasValue: boolean; value: string } {
  const all = readAllPrefs();
  const bucket = all[getCurrentTenantKey()]?.[mode];
  if (!bucket || !Object.prototype.hasOwnProperty.call(bucket, role)) {
    return { hasValue: false, value: '' };
  }
  return { hasValue: true, value: String(bucket[role] || '').trim() };
}

export function saveWorkstationPrinterPreference(
  mode: PrinterTransportMode,
  role: PrinterRole,
  printerName: string,
): void {
  const tenantKey = getCurrentTenantKey();
  const all = readAllPrefs();
  const currentTenant = all[tenantKey] || {};
  const modeBucket = { ...(currentTenant[mode] || {}), [role]: String(printerName || '').trim() };
  all[tenantKey] = { ...currentTenant, [mode]: modeBucket };
  writeAllPrefs(all);
}

/**
 * Runs after settings are saved on this PC. `previous` is what was stored before
 * the save: an unchanged shared value never replaces this PC's own choice.
 */
export function syncWorkstationPrintersFromSettings(
  settings?: Partial<AppSettings> | null,
  previous?: Partial<AppSettings> | null,
): void {
  if (!settings) return;
  const electronRoles: PrinterRole[] = ['cashier', 'barcode', 'document', 'kitchen'];
  for (const role of electronRoles) {
    const key = ELECTRON_SETTING_KEY[role];
    if (!(key in settings)) continue;
    const next = String(settings[key] || '').trim();
    const unchanged = previous != null && next === String(previous[key] || '').trim();
    if (unchanged && readWorkstationPrinterEntry('electron', role).hasValue) continue;
    saveWorkstationPrinterPreference('electron', role, next);
  }
  // When the local Hardware Bridge v1.3+ owns this machine's USB printers,
  // tenant-wide cloud settings must NEVER overwrite this PC's printer preferences.
  if (isBridgeMachinePrinterConfigActive()) return;
  const bridgeRoles: Array<Exclude<PrinterRole, 'kitchen'>> = ['cashier', 'barcode', 'document'];
  for (const role of bridgeRoles) {
    const key = BRIDGE_SETTING_KEY[role];
    if (key in settings) {
      saveWorkstationPrinterPreference('bridge', role, String(settings[key] || '').trim());
    }
  }
}

export function resolveElectronPrinter(
  role: PrinterRole,
  settings?: Partial<AppSettings> | null,
): string {
  const local = readWorkstationPrinterEntry('electron', role);
  if (local.hasValue) return local.value;
  return String(settings?.[ELECTRON_SETTING_KEY[role]] || '').trim();
}

export function resolveBridgePrinter(
  role: Exclude<PrinterRole, 'kitchen'>,
  settings?: Partial<AppSettings> | null,
): string {
  // 1. Machine-local Hardware Bridge config (v1.3+) is authoritative for this physical PC,
  //    surviving browser switches (Chrome/Edge/Incognito), cache clears, and cashier swaps.
  if (activeBridgeMachineConfig?.supported) {
    const bridgePrinters = activeBridgeMachineConfig.printers;
    if (role === 'cashier') {
      if (bridgePrinters.cashier) return bridgePrinters.cashier;
      if (activeBridgeMachineConfig.configured) return '';
    } else if (role === 'barcode') {
      // Barcode stickers must NEVER fall back to the cashier receipt printer.
      if (bridgePrinters.barcode) return bridgePrinters.barcode;
      if (activeBridgeMachineConfig.configured) return '';
    } else if (role === 'document') {
      if (bridgePrinters.document) return bridgePrinters.document;
      if (activeBridgeMachineConfig.configured) return bridgePrinters.cashier || '';
    }
  }

  // 2. Per-browser workstation cache (legacy Bridge v1.2.0 or pre-hydration fallback).
  const local = readWorkstationPrinterEntry('bridge', role);
  if (local.hasValue) {
    if (local.value || role !== 'document') return local.value;
  }

  // 3. Legacy tenant cloud settings fallback (for unconfigured single-PC setups).
  const direct = String(settings?.[BRIDGE_SETTING_KEY[role]] || '').trim();
  if (direct) return direct;

  // Barcode stickers must NEVER fall back to the cashier receipt printer.
  if (role === 'barcode') return '';

  // Document/A4 bridge prints fall back to the configured Windows printer to preserve single-printer setups.
  if (role === 'document') {
    const localCashier = readWorkstationPrinterEntry('bridge', 'cashier');
    if (localCashier.hasValue) return localCashier.value;
    return String(settings?.posWindowsPrinterName || '').trim();
  }

  return '';
}

export function clearWorkstationPrinterPreferencesForCurrentTenant(): void {
  const all = readAllPrefs();
  delete all[getCurrentTenantKey()];
  writeAllPrefs(all);
}

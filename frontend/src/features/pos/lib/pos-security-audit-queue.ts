import { useAuthStore } from '@/stores/auth-store';
import { isFastOfflineMode } from '@/lib/network-circuit-breaker';
import {
  isCloudBrowserWanOffline,
  isElectronOrSelfContainedDesktop,
} from '@/lib/runtime-environment';

export type PosSecurityAuditEventType =
  | 'no_sale'
  | 'cart_remove'
  | 'draft_cancel'
  | 'qty_decrease'
  | 'receipt_reprint'
  | 'weighted_barcode_replay'
  | 'unknown_barcode'
  | 'draft_preview_print'
  | 'held_sale_delete';

export interface PosSecurityAuditPayload {
  eventType: PosSecurityAuditEventType;
  branchId?: number;
  saleId?: number;
  saleDocNo?: string;
  managerPin?: string;
  productId?: number;
  productName?: string;
  qty?: number;
  previousQty?: number;
  unitPrice?: number;
  removedValue?: number;
  total?: number;
  cartItemsCount?: number;
  items?: Array<{
    productId?: number;
    productName: string;
    qty: number;
    previousQty?: number;
    unitName?: string;
    unitPrice: number;
    lineTotal: number;
    discount?: number;
  }>;
  sourceBarcode?: string;
  terminalCode?: string;
  note?: string;
}

export interface QueuedPosSecurityAuditEvent {
  id: string;
  scopeKey: string;
  queuedAt: string;
  payload: PosSecurityAuditPayload;
}

const SECURITY_AUDIT_QUEUE_KEY = 'zsystems_pos_security_audit_queue';
const SEEN_WEIGHTED_BARCODES_KEY = 'zsystems_pos_seen_weighted_barcodes';
const MAX_QUEUED_SECURITY_EVENTS = 250;
const MAX_SEEN_WEIGHTED_PER_SHIFT = 500;
const MAX_STORED_SHIFT_BUCKETS = 6;

const inMemorySeenWeightedByScopeShift = new Map<string, Set<string>>();

function resolveCurrentScopeKey(): string {
  try {
    const state = useAuthStore.getState();
    const tenantId = String(state.tenant?.id || state.user?.tenantId || '').trim();
    const accountId = String(state.tenant?.accountId || state.user?.accountId || '').trim();
    if (!tenantId || !accountId) return '';
    return `${tenantId}::${accountId}`;
  } catch {
    return '';
  }
}

function isNetworkFailure(error: unknown): boolean {
  if (isElectronOrSelfContainedDesktop()) return false;
  if (isCloudBrowserWanOffline() || isFastOfflineMode()) return true;
  const err = error as { status?: number; code?: string } | null;
  if (!err) return false;
  return (
    err.status === 0 ||
    err.status === 408 ||
    err.status === 502 ||
    err.status === 503 ||
    err.status === 504 ||
    err.code === 'network_error' ||
    err.code === 'timeout'
  );
}

function readAllQueuedEvents(): QueuedPosSecurityAuditEvent[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(SECURITY_AUDIT_QUEUE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is QueuedPosSecurityAuditEvent =>
        Boolean(
          entry &&
            typeof entry === 'object' &&
            typeof (entry as QueuedPosSecurityAuditEvent).id === 'string' &&
            typeof (entry as QueuedPosSecurityAuditEvent).scopeKey === 'string' &&
            (entry as QueuedPosSecurityAuditEvent).payload &&
            typeof (entry as QueuedPosSecurityAuditEvent).payload === 'object',
        ),
    );
  } catch {
    return [];
  }
}

function writeAllQueuedEvents(events: QueuedPosSecurityAuditEvent[]): void {
  if (typeof window === 'undefined') return;
  try {
    const bounded =
      events.length > MAX_QUEUED_SECURITY_EVENTS
        ? events.slice(events.length - MAX_QUEUED_SECURITY_EVENTS)
        : events;
    window.localStorage.setItem(SECURITY_AUDIT_QUEUE_KEY, JSON.stringify(bounded));
  } catch {
    // Storage unavailable or full — ignore silently so POS UI never crashes.
  }
}

export function enqueuePosSecurityAuditEvent(payload: PosSecurityAuditPayload): QueuedPosSecurityAuditEvent | null {
  // Interactive No-Sale drawer kicks require online shift/manager check when PIN-gated; never queue managerPin.
  if (payload.eventType === 'no_sale') return null;
  const scopeKey = resolveCurrentScopeKey();
  if (!scopeKey) return null;
  const sanitizedPayload: PosSecurityAuditPayload = { ...payload };
  delete sanitizedPayload.managerPin;

  const entry: QueuedPosSecurityAuditEvent = {
    id:
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `sec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    scopeKey,
    queuedAt: new Date().toISOString(),
    payload: sanitizedPayload,
  };
  const current = readAllQueuedEvents();
  current.push(entry);
  writeAllQueuedEvents(current);
  return entry;
}

export function getPendingPosSecurityAuditQueue(): QueuedPosSecurityAuditEvent[] {
  const scopeKey = resolveCurrentScopeKey();
  if (!scopeKey) return [];
  return readAllQueuedEvents().filter((item) => item.scopeKey === scopeKey);
}

export async function dispatchPosSecurityAuditEvent(
  payload: PosSecurityAuditPayload,
  postRaw: (body: PosSecurityAuditPayload) => Promise<unknown>,
): Promise<unknown> {
  if (
    !isElectronOrSelfContainedDesktop() &&
    payload.eventType !== 'no_sale' &&
    (isCloudBrowserWanOffline() || isFastOfflineMode())
  ) {
    enqueuePosSecurityAuditEvent(payload);
    return { ok: true, queuedOffline: true };
  }
  try {
    return await postRaw(payload);
  } catch (error) {
    if (payload.eventType !== 'no_sale' && isNetworkFailure(error)) {
      enqueuePosSecurityAuditEvent(payload);
      return { ok: true, queuedOffline: true };
    }
    throw error;
  }
}

export async function flushPosSecurityAuditQueue(
  postRaw: (body: PosSecurityAuditPayload) => Promise<unknown>,
): Promise<{ flushed: number; remaining: number }> {
  const scopeKey = resolveCurrentScopeKey();
  if (!scopeKey) return { flushed: 0, remaining: 0 };
  const all = readAllQueuedEvents();
  const mine = all.filter((item) => item.scopeKey === scopeKey);
  if (mine.length === 0) return { flushed: 0, remaining: 0 };

  const flushedIds = new Set<string>();
  for (const item of mine) {
    try {
      const notePrefix = item.payload.note ? `${item.payload.note} ` : '';
      await postRaw({
        ...item.payload,
        note: `${notePrefix}[مسجل أوفلاين بتاريخ ${item.queuedAt}]`.slice(0, 500),
      });
      flushedIds.add(item.id);
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (status === 401 || isNetworkFailure(error)) {
        break;
      }
      // Drop malformed 400/422 items so one bad payload never blocks subsequent audit logs.
      if (status === 400 || status === 422) {
        flushedIds.add(item.id);
        continue;
      }
      break;
    }
  }

  if (flushedIds.size > 0) {
    const remainingAll = readAllQueuedEvents().filter((item) => !flushedIds.has(item.id));
    writeAllQueuedEvents(remainingAll);
  }

  return {
    flushed: flushedIds.size,
    remaining: mine.length - flushedIds.size,
  };
}

/**
 * Shift-scoped persistent weighted-barcode tracker so pressing F5 never clears
 * already-scanned scale stickers in the active cashier shift.
 */
export function checkAndMarkWeightedBarcodeSeen(shiftIdOrKey: string, rawBarcode: string): boolean {
  const clean = String(rawBarcode || '').trim();
  if (clean.length < 10) return false;
  const scopeKey = resolveCurrentScopeKey() || 'local';
  const bucketKey = `${scopeKey}::${String(shiftIdOrKey || 'active_session').trim()}`;

  let memSet = inMemorySeenWeightedByScopeShift.get(bucketKey);
  if (!memSet) {
    memSet = new Set<string>();
    if (typeof window !== 'undefined') {
      try {
        const storedRaw = window.localStorage.getItem(SEEN_WEIGHTED_BARCODES_KEY);
        const parsed: unknown = storedRaw ? JSON.parse(storedRaw) : null;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const list = (parsed as Record<string, unknown>)[bucketKey];
          if (Array.isArray(list)) {
            for (const code of list) {
              if (typeof code === 'string' && code) memSet.add(code);
            }
          }
        }
      } catch {
        // Ignore storage parse failure
      }
    }
    inMemorySeenWeightedByScopeShift.set(bucketKey, memSet);
    if (inMemorySeenWeightedByScopeShift.size > MAX_STORED_SHIFT_BUCKETS) {
      const oldest = inMemorySeenWeightedByScopeShift.keys().next().value;
      if (oldest) inMemorySeenWeightedByScopeShift.delete(oldest);
    }
  }

  if (memSet.has(clean)) {
    return true;
  }

  memSet.add(clean);
  if (memSet.size > MAX_SEEN_WEIGHTED_PER_SHIFT) {
    const first = memSet.values().next().value;
    if (first) memSet.delete(first);
  }

  if (typeof window !== 'undefined') {
    try {
      const storedRaw = window.localStorage.getItem(SEEN_WEIGHTED_BARCODES_KEY);
      const parsed: unknown = storedRaw ? JSON.parse(storedRaw) : null;
      const mapObj: Record<string, string[]> =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? { ...(parsed as Record<string, string[]>) }
          : {};
      mapObj[bucketKey] = Array.from(memSet);
      const keys = Object.keys(mapObj);
      if (keys.length > MAX_STORED_SHIFT_BUCKETS) {
        for (const oldKey of keys.slice(0, keys.length - MAX_STORED_SHIFT_BUCKETS)) {
          delete mapObj[oldKey];
        }
      }
      window.localStorage.setItem(SEEN_WEIGHTED_BARCODES_KEY, JSON.stringify(mapObj));
    } catch {
      // Ignore storage write failure
    }
  }

  return false;
}

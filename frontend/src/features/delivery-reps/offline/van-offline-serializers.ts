/**
 * Allowlist serializers for offline van operations (Pack 1, P0-01/02/03).
 *
 * Same discipline as `buildVanExecuteSaleSyncPayload`: the backend runs
 * `forbidNonWhitelisted: true`, so a single display-only key
 * (customerName, docNo, note, returnDocNo, totalAmount, repId, repName,
 * vehiclePlate) turns the whole sync replay into a 400 poison pill.
 * Each builder emits EXACTLY its DTO fields plus the stable clientTxId
 * persisted in the outbox record at creation time — never a fresh id
 * per retry, so the server can deduplicate replays.
 *
 * Field lists mirror the backend DTOs:
 * - RecordCollectionDto (van-driver-orders.dto.ts)
 * - SubmitFieldReturnDto + FieldReturnItemDto (van-driver-orders.dto.ts)
 * - SubmitLoadRequisitionDto + LoadRequisitionItemDto
 *   (submit-load-requisition.dto.ts)
 */
import { correctedNow, resolveVanTimezone } from '../utils/van-clock';
import { exactBaseQty } from '@/shared/utils/unit-base-qty';

export function generateVanClientTxId(): string {
  // One real UUID per offline operation: the server deduplicates
  // every van write on (tenant_id, client_tx_id), so the key must
  // be globally unique, never a timestamp/random short string.
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function vanOfflineTodayYYMMDD(): string {
  // Doc-number day from the corrected clock in the tenant zone —
  // a phone 2h behind near midnight must not date the doc yesterday.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: resolveVanTimezone(),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(correctedNow());
  const get = (type: string) => parts.find((part) => part.type === type)?.value || '';
  return `${get('year').slice(-2)}${get('month')}${get('day')}`;
}

type Raw = Record<string, unknown>;

function asRaw(value: unknown): Raw {
  return value && typeof value === 'object' ? (value as Raw) : {};
}

function putNum(out: Raw, raw: Raw, key: string): void {
  if (raw[key] != null && Number.isFinite(Number(raw[key]))) out[key] = Number(raw[key]);
}

function putPosInt(out: Raw, raw: Raw, key: string): void {
  if (raw[key] != null && Number(raw[key]) >= 1) out[key] = Number(raw[key]);
}

function putStr(out: Raw, raw: Raw, key: string): void {
  if (typeof raw[key] === 'string' && raw[key] !== '') out[key] = raw[key];
}

function stableClientTxId(raw: Raw, fallbackClientTxId?: string): string | undefined {
  if (typeof raw.clientTxId === 'string' && raw.clientTxId) return raw.clientTxId;
  return fallbackClientTxId || undefined;
}

const COLLECTION_PAYMENT_METHODS = new Set(['cash', 'instapay', 'vodafone_cash', 'bank_transfer']);
const RETURN_REASONS = new Set([
  'damaged',
  'expired',
  'manufacturing_defect',
  'stagnant',
  'order_mismatch',
  'customer_request',
]);

/** RecordCollectionDto fields + clientTxId. Legacy `note` maps to `notes`. */
export function buildVanCollectionSyncPayload(
  rawInput: unknown,
  fallbackClientTxId?: string,
): Raw {
  const raw = asRaw(rawInput);
  const out: Raw = {
    tripId: Number(raw.tripId),
    customerId: Number(raw.customerId),
    amount: Number(raw.amount),
  };
  if (typeof raw.paymentMethod === 'string' && COLLECTION_PAYMENT_METHODS.has(raw.paymentMethod)) {
    out.paymentMethod = raw.paymentMethod;
  }
  putStr(out, raw, 'transferReference');
  putStr(out, raw, 'transferReceiptUrl');
  // DTO accepts `notes` only; the offline form historically stored `note`.
  const notes = typeof raw.notes === 'string' && raw.notes ? raw.notes : raw.note;
  if (typeof notes === 'string' && notes) out.notes = notes;
  putNum(out, raw, 'gpsLat');
  putNum(out, raw, 'gpsLng');
  const clientTxId = stableClientTxId(raw, fallbackClientTxId);
  if (clientTxId) out.clientTxId = clientTxId;
  putStr(out, raw, 'offlineCreatedAt');
  return out;
}

/** SubmitFieldReturnDto + FieldReturnItemDto fields + clientTxId. */
export function buildVanFieldReturnSyncPayload(
  rawInput: unknown,
  fallbackClientTxId?: string,
): Raw {
  const raw = asRaw(rawInput);
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items = rawItems.map((entry) => {
    const it = asRaw(entry);
    const clean: Raw = {
      productId: Number(it.productId),
      qty: Number(it.qty),
      unitPrice: Number(it.unitPrice),
    };
    putPosInt(clean, it, 'saleItemId');
    putNum(clean, it, 'unitMultiplier');
    putStr(clean, it, 'unitName');
    return clean;
  });

  const out: Raw = {
    tripId: Number(raw.tripId),
    customerId: Number(raw.customerId),
    saleId: Number(raw.saleId),
    items,
  };
  if (typeof raw.returnReason === 'string' && RETURN_REASONS.has(raw.returnReason)) {
    out.returnReason = raw.returnReason;
  }
  if (raw.refundMethod === 'credit' || raw.refundMethod === 'cash') {
    out.refundMethod = raw.refundMethod;
  }
  putStr(out, raw, 'notes');
  putStr(out, raw, 'offlineCreatedAt');
  const clientTxId = stableClientTxId(raw, fallbackClientTxId);
  if (clientTxId) out.clientTxId = clientTxId;
  return out;
}

/** SubmitLoadRequisitionDto + LoadRequisitionItemDto fields + clientTxId. */
export function buildVanLoadRequisitionSyncPayload(
  rawInput: unknown,
  fallbackClientTxId?: string,
): Raw {
  const raw = asRaw(rawInput);
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items = rawItems.map((entry) => {
    const it = asRaw(entry);
    const clean: Raw = {
      productId: Number(it.productId),
      qty: Number(it.qty),
    };
    putPosInt(clean, it, 'sourceWarehouseId');
    putStr(clean, it, 'sourceWarehouseName');
    putStr(clean, it, 'unitName');
    if (typeof it.isWeight === 'boolean') clean.isWeight = it.isWeight;
    putStr(clean, it, 'packingText');
    putNum(clean, it, 'cartons');
    putNum(clean, it, 'pieces');
    putNum(clean, it, 'cartonMultiplier');
    putStr(clean, it, 'packagingUnitName');
    return clean;
  });

  const out: Raw = { items };
  putPosInt(out, raw, 'sourceWarehouseId');
  putStr(out, raw, 'notes');
  const clientTxId = stableClientTxId(raw, fallbackClientTxId);
  if (clientTxId) out.clientTxId = clientTxId;
  return out;
}

export const VAN_OFFLINE_KNOWN_OP_TYPES = new Set([
  'sale',
  'collection',
  'return',
  'load_requisition',
]);

export function isKnownVanOfflineOpType(type: unknown): boolean {
  return typeof type === 'string' && VAN_OFFLINE_KNOWN_OP_TYPES.has(type);
}

/**
 * P1-49: the outbox replays in creation order (createdAt ascending) so a
 * collection can never reach the server before the sale it collects.
 * clientTxId breaks ties deterministically.
 */
export function sortVanOutboxByCreatedAt<T extends { createdAt?: string; clientTxId: string }>(
  items: T[],
): T[] {
  return [...items].sort((a, b) => {
    const byTime = String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    return byTime !== 0 ? byTime : a.clientTxId.localeCompare(b.clientTxId);
  });
}

/**
 * P1-55: aggregate duplicate sale lines per product in base units
 * (qty x unitMultiplier) so two lines that each fit the van stock
 * cannot oversell it together.
 */
export function aggregateVanSaleBaseQty(
  items: Array<{ productId: number; qty: number; unitMultiplier?: number }>,
): Map<number, number> {
  const totals = new Map<number, number>();
  for (const item of items || []) {
    const qty = Number(item.qty || 0);
    if (!(qty > 0)) continue;
    const mult = Number(item.unitMultiplier || 1);
    const baseQty = exactBaseQty(qty, Number.isFinite(mult) && mult > 0 ? mult : 1);
    const productId = Number(item.productId);
    totals.set(productId, (totals.get(productId) || 0) + baseQty);
  }
  return totals;
}

/**
 * Returns the first product whose aggregated requested base qty exceeds
 * the on-device van stock, or null. Two cases (owner decision
 * 2026-12-17), never conflated:
 * - snapshotLoaded (the trip stock snapshot was loaded on this
 *   device): a product absent from it has stock 0 and is blocked.
 * - snapshot absent entirely (never loaded): nothing is blocked
 *   here; the caller warns the rep and the server verifies on sync.
 * A known stock figure is never silently clamped.
 */
export function findVanOfflineOversell(
  items: Array<{ productId: number; qty: number; unitMultiplier?: number }>,
  stockByProductId: Map<number, number>,
  snapshotLoaded: boolean,
): { productId: number; requested: number; available: number } | null {
  if (!snapshotLoaded) return null;
  for (const [productId, requested] of aggregateVanSaleBaseQty(items)) {
    const available = stockByProductId.has(productId)
      ? Number(stockByProductId.get(productId) || 0)
      : 0;
    if (requested > available + 1e-9) return { productId, requested, available };
  }
  return null;
}

/**
 * INV-VAN-SUPERVISOR-PIN-NEVER-STORED: a supervisor approval PIN is
 * verified by the server online only. It is never written to
 * IndexedDB or localStorage, never queued in the offline outbox, and
 * any legacy copy found on the device is purged (see
 * purgeLegacySupervisorPins in van-offline-outbox.ts). An operation
 * that needs supervisor approval therefore cannot be completed
 * offline: it is refused with this explicit message instead of
 * queueing the PIN for a later replay.
 */
export const VAN_OFFLINE_SUPERVISOR_PIN_MESSAGE =
  'اعتماد المشرف برمز PIN يتطلب اتصالاً بالإنترنت للتحقق على السيرفر — لا يمكن إتمام هذه العملية دون اتصال، ولا يُحفظ رمز المشرف على الجهاز. اتصل بالإنترنت ثم حاول مرة أخرى.';

export const VAN_RETURN_ONLINE_REQUIRED_MESSAGE =
  'تسجيل المرتجع يتطلب اتصالاً بالإنترنت — لا يُحفظ المرتجع دون اتصال. اتصل بالإنترنت ثم أرسل المرتجع مرة أخرى.';

export const VAN_LOAD_ONLINE_REQUIRED_MESSAGE =
  'طلب التحميل يتطلب اتصالاً بالإنترنت — لا يُحفظ طلب التحميل دون اتصال. اتصل بالإنترنت ثم أرسل الطلب مرة أخرى.';

/** Every spelling a supervisor/manager approval PIN travels under. */
export const VAN_SUPERVISOR_PIN_FIELDS: ReadonlySet<string> = new Set([
  'supervisorOverridePin',
  'supervisorPin',
  'managerPin',
  'supervisor_override_pin',
  'supervisor_pin',
  'manager_pin',
]);

export function hasSupervisorPin(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((entry) => hasSupervisorPin(entry));
  for (const [key, entry] of Object.entries(value as Raw)) {
    if (VAN_SUPERVISOR_PIN_FIELDS.has(key) && typeof entry === 'string' && entry.trim() !== '') {
      return true;
    }
    if (entry && typeof entry === 'object' && hasSupervisorPin(entry)) return true;
  }
  return false;
}

/**
 * Deep copy with every supervisor PIN field removed. Returns the
 * copy plus how many fields were removed, so the legacy purge only
 * rewrites records that actually carried a PIN.
 */
export function stripSupervisorPinFields<T>(value: T): { value: T; removed: number } {
  let removed = 0;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map((entry) => walk(entry));
    if (!node || typeof node !== 'object') return node;
    const out: Raw = {};
    for (const [key, entry] of Object.entries(node as Raw)) {
      if (VAN_SUPERVISOR_PIN_FIELDS.has(key)) {
        removed += 1;
        continue;
      }
      out[key] = walk(entry);
    }
    return out;
  };
  return { value: walk(value) as T, removed };
}

/** Refuse to queue an offline operation carrying a supervisor PIN. */
export function assertNoSupervisorPinForOffline(payload: unknown): void {
  if (hasSupervisorPin(payload)) {
    throw new Error(VAN_OFFLINE_SUPERVISOR_PIN_MESSAGE);
  }
}

/**
 * Stable clientTxId for an online-only submit (return / load
 * request): retrying the SAME payload after a lost response reuses
 * the id, so the server deduplicates instead of creating a second
 * document; editing the payload mints a fresh id.
 */
export function resolveStableVanClientTxId(
  current: { fingerprint: string; clientTxId: string } | null,
  fingerprint: string,
): { clientTxId: string; next: { fingerprint: string; clientTxId: string } } {
  if (current && current.fingerprint === fingerprint && current.clientTxId) {
    return { clientTxId: current.clientTxId, next: current };
  }
  const next = { fingerprint, clientTxId: generateVanClientTxId() };
  return { clientTxId: next.clientTxId, next };
}

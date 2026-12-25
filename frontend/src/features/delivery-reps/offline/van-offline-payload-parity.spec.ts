import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setGlobalSystemCurrency } from '@/lib/currencies';
import { useAuthStore } from '@/stores/auth-store';
import { vanSalesApi } from '../api/van-sales.api';
import {
  buildVanExecuteSaleSyncPayload,
  computeVanSaleTotals,
} from '../utils/van-money.utils';
import { STORE_OUTBOX, openVanOfflineDb } from './van-offline-outbox';
import { vanOfflineDb } from './van-sales-offline.db';
import { vanSyncEngine } from './van-sync.engine';

interface MockIdbRequest<T = unknown> {
  result: T | undefined;
  error: unknown;
  onsuccess: ((ev: { target: MockIdbRequest<T> }) => void) | null;
  onerror: ((ev: { target: MockIdbRequest<T> }) => void) | null;
  onupgradeneeded?: ((ev: { target: MockIdbRequest<T> }) => void) | null;
}

function createMemoryIndexedDb() {
  const stores = new Map<string, { keyPath: string; rows: Map<unknown, unknown> }>();

  const makeRequest = <T>(executor: () => T): MockIdbRequest<T> => {
    const req: MockIdbRequest<T> = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };

  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string, opts: { keyPath: string }) => {
      stores.set(name, { keyPath: opts.keyPath, rows: new Map() });
      return { createIndex: () => {} };
    },
    close: () => {},
    transaction: (_names: string[]) => {
      const tx: { oncomplete: ((ev: { target: unknown }) => void) | null; onerror: ((ev: { target: unknown }) => void) | null; onabort: ((ev: { target: unknown }) => void) | null; error: unknown; objectStore?: (name: string) => unknown } = { oncomplete: null, onerror: null, onabort: null, error: null };
      let pendingOps = 0;
      let finished = false;
      const scheduleComplete = () => {
        if (finished) return;
        queueMicrotask(() => {
          if (!finished && pendingOps === 0) { finished = true; tx.oncomplete?.({ target: tx }); }
        });
      };
      tx.objectStore = (name: string) => {
        const store = stores.get(name);
        if (!store) throw new Error(`Missing object store: ${name}`);
        const runOp = <T>(fn: () => T) => {
          pendingOps++;
          return makeRequest(() => { try { return fn(); } finally { pendingOps--; scheduleComplete(); } });
        };
        return {
          put: (value: Record<string, unknown>) => runOp(() => {
            const cloned = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
            store.rows.set(cloned[store.keyPath], cloned);
            return cloned[store.keyPath];
          }),
          get: (key: unknown) => runOp(() => {
            const found = store.rows.get(key);
            return found ? JSON.parse(JSON.stringify(found)) : undefined;
          }),
          getAll: () => runOp(() => Array.from(store.rows.values()).map((row) => JSON.parse(JSON.stringify(row)))),
          clear: () => runOp(() => { store.rows.clear(); }),
        };
      };
      scheduleComplete();
      return tx;
    },
  };

  return {
    open: () => {
      const req: MockIdbRequest<typeof db> = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => { if (stores.size === 0) req.onupgradeneeded?.({ target: req }); req.onsuccess?.({ target: req }); });
      return req;
    },
  };
}

function setDriverSession(tenantId: string, repId: number) {
  localStorage.setItem('zs_driver_portal_token', `tok-${tenantId}-${repId}`);
  localStorage.setItem(
    'zs_driver_portal_rep',
    JSON.stringify({ id: repId, tenantId, name: 'مندوب تكافؤ', isVanRep: true }),
  );
}

const EXECUTE_SALE_DTO_ALLOWED_KEYS = new Set([
  'tripId', 'customerId', 'customerName', 'customerPhone', 'paymentMethod', 'paidAmount', 'items', 'notes',
  'deliveryGpsLat', 'deliveryGpsLng', 'gpsMissingReason', 'deliveryProofPhoto', 'packagingBreakdown',
  'clientTxId', 'cashDiscountAmount', 'subtotal', 'discount', 'supervisorOverridePin', 'supervisorOverrideReason',
  'transferReference', 'transferReceiptUrl', 'recipientName', 'recipientPhone', 'recipientRole',
  'recipientSignature', 'offlineCreatedAt', 'visitStartedAt',
]);

const EXECUTE_SALE_ITEM_DTO_ALLOWED_KEYS = new Set([
  'productId', 'unitId', 'qty', 'unitPrice', 'unitName', 'unitMultiplier',
  'isBonus', 'bonusReason', 'originalPrice', 'lineDiscount',
]);

describe('Van Offline vs Online Payload & Totals Parity (4B-2)', () => {
  const originalIndexedDb = window.indexedDB;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    setGlobalSystemCurrency('EGP');
    useAuthStore.setState({ tenant: null, user: null } as Parameters<typeof useAuthStore.setState>[0]);
    vanOfflineDb.__resetDbForTests();
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      writable: true,
      value: createMemoryIndexedDb(),
    });
  });

  afterEach(() => {
    vanOfflineDb.__resetDbForTests();
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      writable: true,
      value: originalIndexedDb,
    });
    setGlobalSystemCurrency('EGP');
  });

  it('preserves invoice cashDiscountAmount, bonus zeroing, lineDiscount, and strict DTO whitelist on sync, with no supervisor PIN stored or sent', async () => {
    setDriverSession('t-van-parity', 10);
    const syncedPayloads: Array<Record<string, unknown>> = [];
    vi.spyOn(vanSalesApi, 'executeSale').mockImplementation(async (payload) => {
      syncedPayloads.push(payload as unknown as Record<string, unknown>);
      return {
        ok: true,
        saleId: 801,
        docNo: 'VAN-261209-0001',
        total: 255,
        paymentMethod: payload.paymentMethod,
        customerName: payload.customerName || 'عميل',
        itemsCount: payload.items.length,
      };
    });

    // 3 x 100 = 300 gross; lineDiscount = 15 -> 285; bonus line (unitPrice 50, isBonus=true) -> 0;
    // invoice cashDiscountAmount = 30 -> net total = 255; total discount = 45.
    const recorded = await vanOfflineDb.recordOfflineSale({
      tripId: 90,
      clientTxId: 'van-parity-tx-1',
      customerId: 502,
      customerName: 'عميل فان',
      paymentMethod: 'cash',
      paidAmount: 255,
      cashDiscountAmount: 30,
      notes: 'فاتورة بخصم وبونص',
      deliveryGpsLat: 30.0444,
      deliveryGpsLng: 31.2357,
      packagingBreakdown: { cartonsCount: 2, piecesCount: 4, itemsCount: 2 },
      items: [
        {
          productId: 102,
          productName: 'صنف مدفوع',
          qty: 3,
          unitPrice: 100,
          originalPrice: 100,
          lineDiscount: 15,
          unitName: 'قطعة',
          unitMultiplier: 1,
        },
        {
          productId: 109,
          productName: 'صنف بونص',
          qty: 1,
          unitPrice: 50,
          isBonus: true,
          bonusReason: 'بونص ترويجي',
          unitName: 'قطعة',
          unitMultiplier: 1,
        },
      ],
    });

    expect(recorded.clientTxId).toBe('van-parity-tx-1');
    expect(recorded.subtotal).toBe(300);
    expect(recorded.discount).toBe(45);
    expect(recorded.total).toBe(255);
    expect(recorded.paidAmount).toBe(255);
    expect(recorded.cashPaid).toBe(255);
    expect(recorded.creditAmount).toBe(0);

    const syncResult = await vanSyncEngine.syncAll();
    expect(syncResult.syncedCount).toBe(1);
    expect(syncResult.failedCount).toBe(0);
    expect(syncedPayloads).toHaveLength(1);

    const sent = syncedPayloads[0];
    // Exact numeric parity with online Van checkout payload
    expect(sent.clientTxId).toBe('van-parity-tx-1');
    expect(sent.subtotal).toBe(300);
    expect(sent.discount).toBe(45);
    expect(sent.cashDiscountAmount).toBe(30);
    expect(sent.paidAmount).toBe(255);
    expect(sent.deliveryGpsLat).toBe(30.0444);
    expect(sent.deliveryGpsLng).toBe(31.2357);
    expect(sent.supervisorOverridePin).toBeUndefined();
    expect(sent.supervisorOverrideReason).toBeUndefined();
    expect(sent.packagingBreakdown).toEqual({ cartonsCount: 2, piecesCount: 4, itemsCount: 2 });

    // Strict ExecuteSaleDto whitelist (forbidNonWhitelisted: true) — zero stray keys
    for (const key of Object.keys(sent)) {
      expect(EXECUTE_SALE_DTO_ALLOWED_KEYS.has(key), `unexpected non-whitelisted DTO key: ${key}`).toBe(true);
    }
    const sentItems = sent.items as Array<Record<string, unknown>>;
    expect(sentItems).toHaveLength(2);
    expect(sentItems[0].lineDiscount).toBe(15);
    expect(sentItems[1].isBonus).toBe(true);
    for (const it of sentItems) {
      for (const k of Object.keys(it)) {
        expect(EXECUTE_SALE_ITEM_DTO_ALLOWED_KEYS.has(k), `unexpected item DTO key: ${k}`).toBe(true);
      }
    }
  });

  it('computes exact split creditAmount and isolates bank/instapay sales from trip cashCollected', async () => {
    setDriverSession('t-van-parity', 10);
    await vanOfflineDb.saveSnapshot({
      hasActiveTrip: true,
      trip: { id: 90, salesAmount: 0, cashCollected: 0, creditSales: 0 },
      sales: [],
      recentSales: [],
      // Loaded snapshot: products absent from it have stock 0 and the
      // offline sale is blocked, so the sold products are seeded.
      inventory: [
        { productId: 102, productName: 'صنف', qty: 10, retailPrice: 100 },
        { productId: 103, productName: 'صنف', qty: 10, retailPrice: 100 },
      ],
      customers: [{ id: 502, name: 'عميل آجل', balance: 50 }],
    } as unknown as Parameters<typeof vanOfflineDb.saveSnapshot>[0]);

    // Split sale: 3 x 100 - 30 cashDiscountAmount = 270; paidAmount = 100 -> cashPaid = 100, creditAmount = 170
    const splitRes = await vanOfflineDb.recordOfflineSale({
      tripId: 90,
      customerId: 502,
      customerName: 'عميل آجل',
      paymentMethod: 'split',
      paidAmount: 100,
      cashDiscountAmount: 30,
      items: [{ productId: 102, qty: 3, unitPrice: 100 }],
    });
    expect(splitRes.total).toBe(270);
    expect(splitRes.cashPaid).toBe(100);
    expect(splitRes.creditAmount).toBe(170);

    // InstaPay sale: 200 settles straight to bank (cashPaid = 0, creditAmount = 0)
    const instapayRes = await vanOfflineDb.recordOfflineSale({
      tripId: 90,
      customerId: 502,
      customerName: 'عميل آجل',
      paymentMethod: 'instapay',
      paidAmount: 200,
      transferReference: 'IPN-998877',
      items: [{ productId: 103, qty: 2, unitPrice: 100 }],
    });
    expect(instapayRes.total).toBe(200);
    expect(instapayRes.paidAmount).toBe(200);
    expect(instapayRes.cashPaid).toBe(0);
    expect(instapayRes.creditAmount).toBe(0);

    const snapshot = await vanOfflineDb.getOfflineActiveTrip();
    expect(snapshot?.trip?.salesAmount).toBe(470);
    expect(snapshot?.trip?.cashCollected).toBe(100); // InstaPay 200 must NOT inflate rep cash custody
    expect(snapshot?.trip?.creditSales).toBe(170);

    const cust = (snapshot?.customers || []).find((c) => Number(c.id) === 502);
    expect(cust?.balance).toBe(220); // 50 opening + 170 split credit
  });

  it('matches backend 3-decimal KWD and system cash discount math without IEEE-754 drift', () => {
    // Matches backend Scenario 4: 3 x 12.345 = 37.035; cashDiscount = 1.115 -> net = 35.920; VAT 5% = 1.796; total = 37.716
    const kwdTotals = computeVanSaleTotals({
      items: [{ qty: 3, unitPrice: 12.345 }],
      paymentMethod: 'cash',
      cashDiscountAmount: 1.115,
      taxRate: 5,
      bookDigits: 3,
    });
    expect(kwdTotals.subtotal).toBe(37.035);
    expect(kwdTotals.discount).toBe(1.115);
    expect(kwdTotals.netBeforeTax).toBe(35.92);
    expect(kwdTotals.taxAmount).toBe(1.796);
    expect(kwdTotals.total).toBe(37.716);
    expect(kwdTotals.cashPaid).toBe(37.716);

    // System cash discount (5%) applies ONLY on immediate full cash, never on credit/split
    const cashWithSystemDisc = computeVanSaleTotals({
      items: [{ qty: 3, unitPrice: 19.99 }], // 59.97
      paymentMethod: 'cash',
      systemCashDiscountPercent: 5,
      bookDigits: 2,
    });
    expect(cashWithSystemDisc.subtotal).toBe(59.97);
    expect(cashWithSystemDisc.systemCashDiscountAmount).toBe(3); // round(59.97 * 0.05 = 2.9985) = 3.00
    expect(cashWithSystemDisc.total).toBe(56.97);

    const creditNoSystemDisc = computeVanSaleTotals({
      items: [{ qty: 3, unitPrice: 19.99 }],
      paymentMethod: 'credit',
      systemCashDiscountPercent: 5,
      bookDigits: 2,
    });
    expect(creditNoSystemDisc.systemCashDiscountAmount).toBe(0);
    expect(creditNoSystemDisc.total).toBe(59.97);
    expect(creditNoSystemDisc.creditAmount).toBe(59.97);

    // INV-VAN-TAX-CASH-PAID-TOTAL: inclusive tax keeps the shelf total
    // and reports the tax inside it; exclusive adds it on top. Cash
    // paid is the tax-inclusive total in both modes.
    const inclusive = computeVanSaleTotals({
      items: [{ qty: 2, unitPrice: 114 }],
      paymentMethod: 'cash',
      taxRate: 14,
      taxMode: 'inclusive',
      bookDigits: 2,
    });
    expect(inclusive.total).toBe(228);
    expect(inclusive.taxAmount).toBe(28);
    expect(inclusive.cashPaid).toBe(228);
    const exclusive = computeVanSaleTotals({
      items: [{ qty: 2, unitPrice: 100 }],
      paymentMethod: 'cash',
      taxRate: 14,
      taxMode: 'exclusive',
      bookDigits: 2,
    });
    expect(exclusive.total).toBe(228);
    expect(exclusive.taxAmount).toBe(28);
    expect(exclusive.cashPaid).toBe(228);
  });

  it('sanitizes pre-upgrade legacy outbox items containing non-whitelisted keys during syncAll', async () => {
    setDriverSession('t-van-parity', 10);
    const db = await openVanOfflineDb();
    const tx = db.transaction([STORE_OUTBOX], 'readwrite');
    tx.objectStore(STORE_OUTBOX).put({
      clientTxId: 'legacy-dirty-payload-1',
      type: 'sale',
      docNo: 'VAN-261209-OFF-0001',
      payload: {
        tripId: 90,
        customerId: 502,
        paymentMethod: 'cash',
        paidAmount: 200,
        docNo: 'VAN-261209-OFF-0001',
        total: 200,
        gpsLat: 30.1,
        gpsLng: 31.2,
        cartonsCount: 3,
        items: [{ productId: 102, productName: 'اسم عرض فقط', qty: 2, unitPrice: 100 }],
      },
      createdAt: '2026-12-09T10:00:00.000Z',
      status: 'pending',
      attempts: 0,
      tenantId: 't-van-parity',
      repId: 10,
      scopeKey: 't-van-parity::rep-10',
    });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    const received: Array<Record<string, unknown>> = [];
    vi.spyOn(vanSalesApi, 'executeSale').mockImplementation(async (payload) => {
      received.push(payload as unknown as Record<string, unknown>);
      return {
        ok: true,
        saleId: 802,
        docNo: 'VAN-261209-0002',
        total: 200,
        paymentMethod: 'cash',
        customerName: 'عميل',
        itemsCount: 1,
      };
    });

    const res = await vanSyncEngine.syncAll();
    expect(res.syncedCount).toBe(1);
    expect(received).toHaveLength(1);
    const cleaned = received[0];
    expect(cleaned.deliveryGpsLat).toBe(30.1);
    expect(cleaned.deliveryGpsLng).toBe(31.2);
    expect(cleaned.packagingBreakdown).toEqual({ cartonsCount: 3 });
    expect('docNo' in cleaned).toBe(false);
    expect('total' in cleaned).toBe(false);
    expect('gpsLat' in cleaned).toBe(false);
    expect('cartonsCount' in cleaned).toBe(false);
    expect('productName' in (cleaned.items as Array<Record<string, unknown>>)[0]).toBe(false);

    // Direct pure sanitizer check
    const direct = buildVanExecuteSaleSyncPayload({
      tripId: 90,
      paymentMethod: 'cash',
      total: 100,
      docNo: 'OFF-1',
      items: [{ productId: 1, productName: 'X', qty: 1, unitPrice: 100 }],
    });
    expect(Object.keys(direct).every((k) => EXECUTE_SALE_DTO_ALLOWED_KEYS.has(k))).toBe(true);
  });
});

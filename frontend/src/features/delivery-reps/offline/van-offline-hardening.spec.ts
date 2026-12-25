import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { overlayPendingOutboxOnSnapshot } from './van-offline-snapshot.helper';
import { loadOfflinePendingHistorySales } from './van-offline-history.helper';
import { vanOfflineDb } from './van-sales-offline.db';
import { resolveCachedReceiptLogo, warmReceiptLogoDataUri } from '@/lib/pos-printing/logo-cache';
import type { VanActiveTripResponse } from '../api/van-sales.api';
import type { OfflineOutboxItem } from './van-offline-outbox';

describe('Van Offline Hardening & Rocket Print Native Bridge (INV-VAN-ROCKET-PRINT-AND-OFFLINE-HARDENING)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('overlayPendingOutboxOnSnapshot preserves unsynced sale stock deductions, customer balance, and trip totals when fresh server snapshot arrives pre-sync', () => {
    const serverSnapshot: VanActiveTripResponse = {
      hasActiveTrip: true,
      trip: {
        id: 55,
        repId: 7,
        repName: 'حسين',
        vanLocationId: 3,
        vanLocationName: 'سيارة حسين',
        sourceWarehouseId: 1,
        sourceWarehouseName: 'المخزن الرئيسي',
        status: 'open',
        openedAt: '2026-12-24T08:00:00.000Z',
        loadedAmount: 5000,
        salesAmount: 1000,
        cashCollected: 600,
        creditSales: 400,
        returnsAmount: 0,
        variance: 0,
      },
      inventory: [
        { productId: 10, productName: 'باونتي', barcode: 'B10', qty: 20, costPrice: 80, retailPrice: 100 },
        { productId: 11, productName: 'شاي', barcode: 'B11', qty: 5, costPrice: 40, retailPrice: 50 },
      ],
      customers: [
        { id: 101, name: 'ماركت السلام', balance: 350, totalCompanyBalance: 350 },
      ],
      recentSales: [{ id: 900, docNo: 'VAN-261224-0001', total: 1000, paymentMethod: 'credit', createdAt: '2026-12-24T09:00:00.000Z' }],
      sales: [{ id: 900, docNo: 'VAN-261224-0001', total: 1000, paymentMethod: 'credit', createdAt: '2026-12-24T09:00:00.000Z' }],
      collections: [],
    };

    const pendingOutbox: OfflineOutboxItem[] = [
      {
        clientTxId: 'tx-sale-1',
        type: 'sale',
        docNo: 'VAN-261224-OFF-0001',
        createdAt: '2026-12-24T10:00:00.000Z',
        status: 'pending',
        payload: {
          tripId: 55,
          customerId: 101,
          customerName: 'ماركت السلام',
          paymentMethod: 'credit',
          subtotal: 300,
          discount: 0,
          items: [{ productId: 10, qty: 3, unitMultiplier: 1, unitPrice: 100 }],
        },
      },
      {
        clientTxId: 'tx-col-1',
        type: 'collection',
        docNo: 'COL-261224-OFF-0001',
        createdAt: '2026-12-24T10:05:00.000Z',
        status: 'pending',
        payload: {
          tripId: 55,
          customerId: 101,
          amount: 100,
          paymentMethod: 'cash',
        },
      },
    ];

    const { snapshot, inventory, customers } = overlayPendingOutboxOnSnapshot(serverSnapshot, pendingOutbox);
    // Stock deducted by 3 units (20 -> 17), never resurrected to 20!
    expect(inventory.find((i) => i.productId === 10)?.qty).toBe(17);
    expect(inventory.find((i) => i.productId === 11)?.qty).toBe(5);
    // Customer balance: 350 + 300 (credit sale) - 100 (collection) = 550
    expect(customers.find((c) => c.id === 101)?.balance).toBe(550);
    // Trip totals include both offline transactions
    expect(snapshot.trip?.salesAmount).toBe(1300);
    expect(snapshot.trip?.creditSales).toBe(700);
    expect(snapshot.trip?.cashCollected).toBe(700);
    // Offline sale is prepended to snapshot sales
    expect((snapshot.sales || [])[0]?.docNo).toBe('VAN-261224-OFF-0001');
  });

  it('overlayPendingOutboxOnSnapshot preserves negative customer advance credit («له») without clamping to zero (INV-VAN-PRINT-CLARITY-AND-OFFLINE-CREDIT)', () => {
    const serverSnapshot: VanActiveTripResponse = {
      hasActiveTrip: true,
      trip: {
        id: 55,
        repId: 7,
        repName: 'حسين',
        vanLocationId: 3,
        vanLocationName: 'سيارة حسين',
        sourceWarehouseId: 1,
        sourceWarehouseName: 'المخزن الرئيسي',
        status: 'open',
        openedAt: '2026-12-25T08:00:00.000Z',
        loadedAmount: 5000,
        salesAmount: 0,
        cashCollected: 0,
        creditSales: 0,
        returnsAmount: 0,
        variance: 0,
      },
      inventory: [],
      customers: [
        { id: 201, name: 'سوبرماركت النور', balance: 0, totalCompanyBalance: 0, availableCredit: 1000 },
        { id: 202, name: 'بقالة الأمل', balance: 200, totalCompanyBalance: 200, availableCredit: 800 },
      ],
      recentSales: [],
      sales: [],
      collections: [],
    };

    const pendingOutbox: OfflineOutboxItem[] = [
      {
        clientTxId: 'tx-adv-1',
        type: 'collection',
        docNo: 'COL-261225-OFF-0001',
        createdAt: '2026-12-25T10:00:00.000Z',
        status: 'pending',
        payload: { tripId: 55, customerId: 201, amount: 500, paymentMethod: 'cash' },
      },
      {
        clientTxId: 'tx-adv-2',
        type: 'collection',
        docNo: 'COL-261225-OFF-0002',
        createdAt: '2026-12-25T10:05:00.000Z',
        status: 'pending',
        payload: { tripId: 55, customerId: 202, amount: 500, paymentMethod: 'cash' },
      },
    ];

    const { customers } = overlayPendingOutboxOnSnapshot(serverSnapshot, pendingOutbox);
    const c201 = customers.find((c) => c.id === 201);
    const c202 = customers.find((c) => c.id === 202);
    expect(c201?.balance).toBe(-500);
    expect(c201?.totalCompanyBalance).toBe(-500);
    expect(c201?.availableCredit).toBe(1500);
    expect(c202?.balance).toBe(-300);
    expect(c202?.totalCompanyBalance).toBe(-300);
    expect(c202?.availableCredit).toBe(1300);
  });

  it('loadOfflinePendingHistorySales exposes queued offline sales for VanSalesHistoryTab reprint', async () => {
    const spy = vi.spyOn(vanOfflineDb, 'getPendingOutbox').mockResolvedValue([
      {
        clientTxId: 'tx-off-2',
        type: 'sale',
        docNo: 'VAN-261224-OFF-0002',
        createdAt: '2026-12-24T11:00:00.000Z',
        status: 'pending',
        payload: {
          tripId: 55,
          customerId: 101,
          customerName: 'ماركت السلام',
          paymentMethod: 'cash',
          subtotal: 250,
          discount: 0,
          paidAmount: 250,
          items: [{ productId: 10, productName: 'باونتي', qty: 2, unitPrice: 125 }],
        },
      },
    ]);
    try {
      const rows = await loadOfflinePendingHistorySales({ paymentFilter: 'all', customers: [] });
      expect(rows).toHaveLength(1);
      expect(rows[0].docNo).toBe('VAN-261224-OFF-0002');
      expect(rows[0].isOffline).toBe(true);
      expect(rows[0].id).toBeLessThan(0);
      expect(rows[0].total).toBe(250);
    } finally {
      spy.mockRestore();
    }
  });

  it('logo-cache persists fetched logo data URIs in localStorage so offline app reopen retains store logo', () => {
    const url = '/uploads/tenant-logo.png';
    const dataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    localStorage.setItem(
      'zs_receipt_logo_data_uri_v1',
      JSON.stringify({ url, normalizedUrl: `http://localhost${url}`, dataUri }),
    );
    warmReceiptLogoDataUri(url);
    expect(resolveCachedReceiptLogo(url)).toBe(dataUri);
  });

  it('VanPrinterBridge.java enforces Rocket Print native transport (4KB SPP chunk, single trailing flush, 0 SPP sleep, 255-row bands, remembered RFCOMM strategy, callback-driven BLE)', () => {
    const javaPath = resolve(process.cwd(), 'android/app/src/main/java/com/zsystems/pos/VanPrinterBridge.java');
    const source = readFileSync(javaPath, 'utf8');
    expect(source).toContain('SPP_CHUNK = 4096');
    expect(source).toContain('lastWinningSppStrategy');
    expect(source).toContain('onCharacteristicWrite');
    expect(source).toContain('int rowsPerChunk = 255;');
    expect(source).not.toContain('Thread.sleep(20)');
    // Classic SPP loop inside writeBytes writes 4KB chunks with zero sleep and a single trailing sppOut.flush()
    const writeBytesStart = source.indexOf('private void writeBytes(byte[] bytes)');
    expect(writeBytesStart).toBeGreaterThan(-1);
    const sppStart = source.indexOf('if (sppOut != null)', writeBytesStart);
    const bleStart = source.indexOf('if (bleGatt != null', sppStart);
    const sppBlock = source.slice(sppStart, bleStart);
    expect(sppBlock).not.toContain('Thread.sleep');
    expect((sppBlock.match(/sppOut\.flush\(\)/g) || []).length).toBe(1);
  });
});

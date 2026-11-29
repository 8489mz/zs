import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkAndMarkWeightedBarcodeSeen,
  dispatchPosSecurityAuditEvent,
  flushPosSecurityAuditQueue,
  getPendingPosSecurityAuditQueue,
} from '@/features/pos/lib/pos-security-audit-queue';
import { isLikelyScannedBarcode } from '@/features/pos/lib/pos-scan-feedback';
import {
  clearDraftSnapshot,
  loadPersistedTerminalPaymentDetails,
  persistTerminalPaymentDetails,
} from '@/features/pos/lib/pos.persistence';
import { buildReceiptDocument } from '@/lib/pos-printing/template-document';
import { createPosWorkspaceActions, type PosWorkspaceActionParams } from '@/features/pos/hooks/usePosWorkspaceActions';
import { useAuthStore } from '@/stores/auth-store';
import type { Product } from '@/types/domain';
import type { PosItem } from '@/features/pos/types/pos.types';

const loggedSecurityEvents: Array<Record<string, unknown>> = [];

vi.mock('@/features/pos/api/pos.api', () => ({
  posApi: {
    logSecurityEvent: vi.fn((payload: Record<string, unknown>) => {
      loggedSecurityEvents.push(payload);
      return Promise.resolve({ ok: true });
    }),
  },
}));

const cheeseWeightedProduct: Product = {
  id: '55',
  name: 'جبنة رومي',
  sku: '12345',
  barcode: '12345',
  categoryId: '',
  supplierId: '',
  costPrice: 180,
  retailPrice: 240,
  wholesalePrice: 220,
  stock: 20,
  minStock: 0,
  notes: '',
  units: [{ id: 'u-kg', name: 'كجم', multiplier: 1, barcode: '', isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true }],
};

function buildBaseParams(overrides: Partial<PosWorkspaceActionParams> = {}): PosWorkspaceActionParams {
  let liveCart: PosItem[] = overrides.cart ? [...overrides.cart] : [];
  return {
    cart: liveCart,
    setCart: vi.fn((updater: PosItem[] | ((c: PosItem[]) => PosItem[])) => {
      liveCart = typeof updater === 'function' ? updater(liveCart) : updater;
      return liveCart;
    }) as unknown as PosWorkspaceActionParams['setCart'],
    selectedLineKey: '',
    setSelectedLineKey: vi.fn(),
    customerId: '',
    setCustomerId: vi.fn(),
    discount: 0,
    setDiscount: vi.fn(),
    deliveryFee: 0,
    setDeliveryFee: vi.fn(),
    discountApprovalGranted: false,
    setDiscountApprovalGranted: vi.fn(),
    discountApprovalSecret: '',
    setDiscountApprovalSecret: vi.fn(),
    wholesaleApprovalGranted: false,
    setWholesaleApprovalGranted: vi.fn(),
    wholesaleApprovalSecret: '',
    setWholesaleApprovalSecret: vi.fn(),
    cashAmount: 0,
    setCashAmount: vi.fn(),
    cardAmount: 0,
    setCardAmount: vi.fn(),
    transferAmount: 0,
    setTransferAmount: vi.fn(),
    paymentType: 'cash',
    setPaymentType: vi.fn(),
    paymentChannel: 'cash',
    setPaymentChannel: vi.fn(),
    note: '',
    setNote: vi.fn(),
    search: '',
    setSearch: vi.fn(),
    priceType: 'retail',
    setPriceType: vi.fn(),
    isPriceTypeLocked: false,
    branchId: '1',
    locationId: '1',
    tableNumber: '',
    setTableNumber: vi.fn(),
    orderType: 'takeaway',
    setOrderType: vi.fn(),
    deliveryFeeMode: 'store_fleet',
    setDeliveryFeeMode: vi.fn(),
    deliveryRepId: '',
    setDeliveryRepId: vi.fn(),
    collectionStatus: '',
    setCollectionStatus: vi.fn(),
    quickAddCode: '',
    setQuickAddCode: vi.fn(),
    quickCustomerName: '',
    setQuickCustomerName: vi.fn(),
    quickCustomerPhone: '',
    setQuickCustomerPhone: vi.fn(),
    quickCustomerAddress: '',
    setQuickCustomerAddress: vi.fn(),
    scannerMessage: '',
    setScannerMessage: vi.fn(),
    setSubmitMessage: vi.fn(),
    lastAddedLineKey: '',
    setLastAddedLineKey: vi.fn(),
    setRecentProductIds: vi.fn(),
    lastSale: null,
    setLastSale: vi.fn(),
    postSaleSaleKey: '',
    setPostSaleSaleKey: vi.fn(),
    requestBarcodeFocus: vi.fn(),
    products: [cheeseWeightedProduct],
    branches: [],
    locations: [],
    currentBranch: null,
    currentLocation: null,
    settings: {
      weightedBarcodeEnabled: true,
      weightedBarcodePrefix: '20',
      antiTheftLockWeightedManualEdit: true,
    },
    totals: { discountValue: 0, deliveryFee: 0, taxRate: 0, pricesIncludeTax: false, total: 0 },
    paidAmount: 0,
    hasOperationalSetup: true,
    hasCatalogReady: true,
    requiresCashierShift: true,
    ownOpenShift: { id: 'shift-77' },
    hasCreditWithoutCustomer: false,
    hasZeroPriceLine: false,
    hasUnderpaidSale: false,
    canSubmitSale: true,
    canSubmitHint: '',
    heldDrafts: [],
    quickCustomerMutation: { mutateAsync: vi.fn() },
    createSale: { mutateAsync: vi.fn() },
    saveHeldDraftMutation: { mutateAsync: vi.fn() },
    deleteHeldDraftMutation: { mutateAsync: vi.fn() },
    clearHeldDraftsMutation: { mutateAsync: vi.fn() },
    discountAuthorizationMutation: { mutateAsync: vi.fn() },
    ...overrides,
  } as PosWorkspaceActionParams;
}

describe('POS Live Sale Anti-Theft & Checkout Integrity', () => {
  beforeEach(() => {
    window.localStorage.clear();
    loggedSecurityEvents.length = 0;
    useAuthStore.setState({
      tenant: { id: 'tenant-a', accountId: 'acc-1' } as never,
      user: { id: '2', role: 'cashier', tenantId: 'tenant-a', accountId: 'acc-1' } as never,
    });
  });

  it('detects weighted barcode replay on the real scanner path (handleQuickAddCodeSubmit) and persists across F5', () => {
    // Prefix 20 + itemCode 12345 + 00500g + EAN-13 check digit 6 -> 13 chars
    const scaleSticker = '2012345005006';
    const actions1 = createPosWorkspaceActions(buildBaseParams());

    expect(actions1.handleQuickAddCodeSubmit(scaleSticker)).toBe(true);
    expect(loggedSecurityEvents).toHaveLength(0);

    // Simulate F5 reload: fresh actions instance, localStorage intact
    const actionsAfterReload = createPosWorkspaceActions(buildBaseParams());
    expect(actionsAfterReload.handleQuickAddCodeSubmit(scaleSticker)).toBe(true);
    expect(loggedSecurityEvents).toHaveLength(1);
    expect(loggedSecurityEvents[0]).toMatchObject({
      eventType: 'weighted_barcode_replay',
      sourceBarcode: scaleSticker,
    });
    expect(checkAndMarkWeightedBarcodeSeen('shift-77', scaleSticker)).toBe(true);
  });

  it('blocks suffix *1 manual weight edit on locked weighted items and logs qty_decrease on normal items', () => {
    const weightedCartLine: PosItem = {
      lineKey: '55::u-kg::retail',
      productId: '55',
      name: 'جبنة رومي',
      unitId: 'u-kg',
      unitName: 'كجم',
      unitMultiplier: 1,
      price: 240,
      costPrice: 180,
      qty: 0.75,
      stockLimit: 20,
      currentStock: 20,
      minStock: 0,
      priceType: 'retail',
      isWeighted: true,
    };
    const lockedParams = buildBaseParams({
      cart: [weightedCartLine],
      selectedLineKey: '55::u-kg::retail',
    });
    const lockedActions = createPosWorkspaceActions(lockedParams);
    expect(lockedActions.handleQuickAddCodeSubmit('*1')).toBe(false);
    expect(lockedParams.setCart).not.toHaveBeenCalled();

    // Normal non-weighted item shrinking from 5 -> 1 via *1 logs qty_decrease
    const normalLine: PosItem = { ...weightedCartLine, isWeighted: false, qty: 5, price: 20 };
    const normalParams = buildBaseParams({
      cart: [normalLine],
      selectedLineKey: '55::u-kg::retail',
    });
    const normalActions = createPosWorkspaceActions(normalParams);
    expect(normalActions.handleQuickAddCodeSubmit('*1')).toBe(true);
    expect(loggedSecurityEvents).toHaveLength(1);
    expect(loggedSecurityEvents[0]).toMatchObject({
      eventType: 'qty_decrease',
      qty: 1,
      previousQty: 5,
      removedValue: 80,
    });
  });

  it('logs unknown_barcode and clears search/quickAddCode on unregistered barcode scan without touching Arabic product searches', () => {
    expect(isLikelyScannedBarcode('6229999999999')).toBe(true);
    expect(isLikelyScannedBarcode('شاي العروسة')).toBe(false);

    const params = buildBaseParams({ search: '6229999999999', quickAddCode: '6229999999999' });
    const actions = createPosWorkspaceActions(params);
    expect(actions.handleQuickAddCodeSubmit('6229999999999')).toBe(false);
    expect(params.setSearch).toHaveBeenCalledWith('');
    expect(params.setQuickAddCode).toHaveBeenCalledWith('');
    expect(loggedSecurityEvents).toHaveLength(1);
    expect(loggedSecurityEvents[0]).toMatchObject({
      eventType: 'unknown_barcode',
      sourceBarcode: '6229999999999',
    });
  });

  it('queues security events durably while offline and flushes them in order upon reconnect', async () => {
    const failingPost = vi.fn().mockRejectedValue({ status: 0, code: 'network_error' });
    const res = await dispatchPosSecurityAuditEvent(
      {
        eventType: 'cart_remove',
        productName: 'زيت ذرة',
        qty: 2,
        unitPrice: 95,
        removedValue: 190,
      },
      failingPost,
    );
    expect(res).toMatchObject({ ok: true, queuedOffline: true });
    expect(getPendingPosSecurityAuditQueue()).toHaveLength(1);

    const onlinePost = vi.fn().mockResolvedValue({ ok: true });
    const flushed = await flushPosSecurityAuditQueue(onlinePost);
    expect(flushed).toEqual({ flushed: 1, remaining: 0 });
    expect(onlinePost).toHaveBeenCalledTimes(1);
    expect(onlinePost.mock.calls[0][0]).toMatchObject({
      eventType: 'cart_remove',
      removedValue: 190,
    });
    expect(getPendingPosSecurityAuditQueue()).toHaveLength(0);
  });

  it('stamps unpaid draft preview banners and persists EDC terminal payment details across F5', () => {
    const doc = buildReceiptDocument({
      pageSize: 'receipt',
      documentLabel: 'مسودة معاينة — غير مسددة',
      documentNumber: 'مسودة غير معتمدة',
      items: [{ name: 'قهوة', qty: 1, price: 85, total: 85 }],
      subtotal: 85,
      discount: 0,
      taxAmount: 0,
      total: 85,
      paidAmount: 0,
      isDraftPreview: true,
    });
    expect(doc.html).toContain('مسودة معاينة غير مسددة — ليست إيصال بيع رسمي');
    expect(doc.html).toContain('DRAFT PREVIEW ONLY — NOT A PAID RECEIPT');

    persistTerminalPaymentDetails({
      terminalId: 'EDC-1',
      authCode: 'AUTH9988',
      approvedAmount: 450,
      rrn: 'RRN123456',
      cardScheme: 'VISA',
    });
    expect(loadPersistedTerminalPaymentDetails()).toMatchObject({
      authCode: 'AUTH9988',
      approvedAmount: 450,
    });
    clearDraftSnapshot();
    expect(loadPersistedTerminalPaymentDetails()).toBeNull();
  });
});

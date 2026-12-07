import { describe, expect, it, vi } from 'vitest';
import {
  addPosItem,
  rekeyPosLine,
  rekeyPosLineForPriceType,
  syncPosCartStock,
  updatePosItemQtyWithOptions,
} from '@/features/pos/lib/pos.domain';
import { createPosWorkspaceBaseActions } from '@/features/pos/hooks/pos-workspace-actions/createPosWorkspaceBaseActions';
import { consolidateReceiptItems } from '@/lib/pos-printing/consolidate-items';
import { buildReceiptDocument } from '@/lib/pos-printing/template';
import { formatSaleForHardwarePrinter } from '@/lib/pos-printing/hardware';
import type { PosWorkspaceActionParams } from '@/features/pos/hooks/usePosWorkspaceActionGroups';
import type { PosItem } from '@/features/pos/types/pos.types';
import type { Product, Sale } from '@/types/domain';

vi.mock('@/lib/http', () => ({
  http: vi.fn(),
  ApiError: class ApiError extends Error {},
}));

const sampleProduct: Product = {
  id: 'p1',
  name: 'بيبسي كانز',
  categoryId: 'c1',
  supplierId: '',
  costPrice: 8,
  retailPrice: 12,
  wholesalePrice: 10,
  stock: 2,
  minStock: 0,
  notes: '',
  barcode: '6221112223334',
  units: [
    { id: 'u1', name: 'قطعة', multiplier: 1, barcode: '6221112223334', isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true },
    { id: 'u2', name: 'كرتونة', multiplier: 6, barcode: '6221112223339', isBaseUnit: false, isSaleUnit: false, isPurchaseUnit: true },
  ],
};

function makeActionParams(overrides: Partial<PosWorkspaceActionParams> = {}): PosWorkspaceActionParams {
  return {
    cart: [],
    setCart: vi.fn(),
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
    branchId: '',
    locationId: '',
    tableNumber: '',
    setTableNumber: vi.fn(),
    orderType: 'takeaway',
    setOrderType: vi.fn(),
    deliveryFeeMode: 'freelance_courier',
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
    setLastSale: vi.fn(),
    postSaleSaleKey: '',
    setPostSaleSaleKey: vi.fn(),
    requestBarcodeFocus: vi.fn(),
    lastSale: null,
    products: [sampleProduct],
    branches: [],
    locations: [],
    currentBranch: null,
    currentLocation: null,
    settings: {},
    totals: { discountValue: 0, deliveryFee: 0, taxRate: 0, pricesIncludeTax: false, total: 0 },
    paidAmount: 0,
    hasOperationalSetup: true,
    hasCatalogReady: true,
    requiresCashierShift: false,
    ownOpenShift: null,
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
  };
}

describe('POS duplicate barcode scan mode (merge vs separate_line)', () => {
  it('merges into the same line by default and creates distinct lines when separateLine is true', () => {
    const plentifulProduct: Product = { ...sampleProduct, stock: 10 };

    let mergedCart = addPosItem([], plentifulProduct, { priceType: 'retail', digits: 2 });
    mergedCart = addPosItem(mergedCart, plentifulProduct, { priceType: 'retail', digits: 2 });
    expect(mergedCart).toHaveLength(1);
    expect(mergedCart[0].qty).toBe(2);

    let separateCart = addPosItem([], plentifulProduct, { priceType: 'retail', digits: 2, separateLine: true });
    separateCart = addPosItem(separateCart, plentifulProduct, { priceType: 'retail', digits: 2, separateLine: true });
    separateCart = addPosItem(separateCart, plentifulProduct, { priceType: 'retail', digits: 2, separateLine: true });

    expect(separateCart).toHaveLength(3);
    expect(separateCart.map((line) => line.qty)).toEqual([1, 1, 1]);
    expect(new Set(separateCart.map((line) => line.lineKey)).size).toBe(3);
  });

  it('enforces total branch stock across sibling separate lines and mixed units', () => {
    let cart = addPosItem([], sampleProduct, { priceType: 'retail', digits: 2, separateLine: true });
    cart = addPosItem(cart, sampleProduct, { priceType: 'retail', digits: 2, separateLine: true });
    expect(cart).toHaveLength(2);

    // Stock is 2; a 3rd separate line must be rejected
    expect(() => addPosItem(cart, sampleProduct, { priceType: 'retail', digits: 2, separateLine: true }))
      .toThrow('الكمية المطلوبة أكبر من المخزون المتاح');

    // Mixed units: stock = 7 -> 1 carton (6) + 1 piece (1) = 7 allowed; another piece rejected
    const multiUnitProduct: Product = { ...sampleProduct, stock: 7 };
    let mixedCart = addPosItem([], multiUnitProduct, { priceType: 'retail', digits: 2, unitId: 'u2', separateLine: true });
    mixedCart = addPosItem(mixedCart, multiUnitProduct, { priceType: 'retail', digits: 2, unitId: 'u1', separateLine: true });
    expect(() => addPosItem(mixedCart, multiUnitProduct, { priceType: 'retail', digits: 2, unitId: 'u1', separateLine: true }))
      .toThrow('الكمية المطلوبة أكبر من المخزون المتاح');
  });

  it('blocks duplicate serial numbers across separate lines while allowing distinct serials', () => {
    const serializedProduct: Product = { ...sampleProduct, stock: 5, trackSerials: true };
    let cart = addPosItem([], serializedProduct, {
      priceType: 'retail',
      digits: 2,
      separateLine: true,
      serialNumber: 'SN-1001',
    });
    cart = addPosItem(cart, serializedProduct, {
      priceType: 'retail',
      digits: 2,
      separateLine: true,
      serialNumber: 'SN-1002',
    });
    expect(cart).toHaveLength(2);
    expect(cart[0].serials).toEqual(['SN-1001']);
    expect(cart[1].serials).toEqual(['SN-1002']);

    expect(() => addPosItem(cart, serializedProduct, {
      priceType: 'retail',
      digits: 2,
      separateLine: true,
      serialNumber: 'sn-1001',
    })).toThrow('تمت إضافة هذا السيريال إلى السلة بالفعل');
  });

  it('caps stepper quantity updates and catalog stock sync across sibling separate lines', () => {
    const stock3Product: Product = { ...sampleProduct, stock: 3 };
    let cart = addPosItem([], stock3Product, { priceType: 'retail', digits: 2, separateLine: true });
    cart = addPosItem(cart, stock3Product, { priceType: 'retail', digits: 2, separateLine: true });

    // Line 1 tries to jump to qty 5 while line 2 holds qty 1 -> capped at 2 (total 3)
    const stepped = updatePosItemQtyWithOptions(cart, cart[0].lineKey, 5, [stock3Product], { digits: 2 });
    expect(stepped[0].qty).toBe(2);
    expect(stepped[1].qty).toBe(1);

    // Now branch stock drops to 2 -> line 1 keeps 2, line 2 is removed during sync
    const shrunkProduct: Product = { ...sampleProduct, stock: 2 };
    const synced = syncPosCartStock(stepped, [shrunkProduct], { digits: 2 });
    expect(synced.cart).toHaveLength(1);
    expect(synced.cart[0].qty).toBe(2);
    expect(synced.removedCount).toBe(1);
  });

  it('preserves unique instance markers when re-keying modifiers or switching price tier', () => {
    const plentifulProduct: Product = { ...sampleProduct, stock: 10 };
    let cart = addPosItem([], plentifulProduct, { priceType: 'retail', digits: 2, separateLine: true, lineKeySuffix: 'line-1' });
    cart = addPosItem(cart, plentifulProduct, { priceType: 'retail', digits: 2, separateLine: true, lineKeySuffix: 'line-2' });

    const modKey1 = rekeyPosLine(cart[0], { modifiers: [{ id: 'm1', name: 'ثلج', price: 2, qty: 1 }] });
    const modKey2 = rekeyPosLine(cart[1], { modifiers: [{ id: 'm1', name: 'ثلج', price: 2, qty: 1 }] });
    expect(modKey1).not.toBe(modKey2);

    const tierKey1 = rekeyPosLineForPriceType(cart[0], 'wholesale');
    const tierKey2 = rekeyPosLineForPriceType(cart[1], 'wholesale');
    expect(tierKey1).not.toBe(tierKey2);
    expect(tierKey1).toContain('::wholesale::');
    expect(tierKey2).toContain('::wholesale::');
  });

  it('wires posDuplicateScanMode=separate_line end-to-end in createPosWorkspaceBaseActions', () => {
    let liveCart: PosItem[] = [];
    const setCart = vi.fn((updater: PosItem[] | ((curr: PosItem[]) => PosItem[])) => {
      liveCart = typeof updater === 'function' ? updater(liveCart) : updater;
      return liveCart;
    });
    const setSelectedLineKey = vi.fn();
    const setLastAddedLineKey = vi.fn();
    const setSubmitMessage = vi.fn();

    const makeLiveActions = () => createPosWorkspaceBaseActions(makeActionParams({
      cart: liveCart,
      setCart,
      setSelectedLineKey,
      setLastAddedLineKey,
      setSubmitMessage,
      selectedLineKey: liveCart[liveCart.length - 1]?.lineKey || '',
      settings: { posDuplicateScanMode: 'separate_line' },
      products: [sampleProduct], // stock = 2
    }));

    expect(makeLiveActions().handleQuickAddCodeSubmit('6221112223334')).toBe(true);
    expect(liveCart).toHaveLength(1);
    const firstKey = liveCart[0].lineKey;
    expect(setSelectedLineKey).toHaveBeenLastCalledWith(firstKey);
    expect(setLastAddedLineKey).toHaveBeenLastCalledWith(firstKey);

    expect(makeLiveActions().handleQuickAddCodeSubmit('6221112223334')).toBe(true);
    expect(liveCart).toHaveLength(2);
    const secondKey = liveCart[1].lineKey;
    expect(secondKey).not.toBe(firstKey);
    expect(setSelectedLineKey).toHaveBeenLastCalledWith(secondKey);
    expect(setLastAddedLineKey).toHaveBeenLastCalledWith(secondKey);

    // 3rd scan exceeds stock=2 -> rejected
    expect(makeLiveActions().handleQuickAddCodeSubmit('6221112223334')).toBe(false);
    expect(liveCart).toHaveLength(2);
    expect(setSubmitMessage).toHaveBeenCalled();

    // Switching price type keeps both lines distinct and repriced to wholesale (10)
    makeLiveActions().applyPriceType('wholesale');
    expect(liveCart).toHaveLength(2);
    expect(liveCart[0].lineKey).not.toBe(liveCart[1].lineKey);
    expect(liveCart[0].price).toBe(10);
    expect(liveCart[1].price).toBe(10);
  });
});

describe('Optional receipt consolidation (printMergeIdenticalReceiptItems)', () => {
  const duplicateItems = [
    { name: 'بيبسي كانز', unitName: 'قطعة', qty: 1, price: 12, total: 12, serials: ['SN-1'] },
    { name: 'شيبسي عائلي', unitName: 'قطعة', qty: 1, price: 15, total: 15 },
    { name: 'بيبسي كانز', unitName: 'قطعة', qty: 1, price: 12, total: 10, lineDiscount: 2, serials: ['SN-2'] },
    { name: 'بيبسي كانز', unitName: 'كرتونة', qty: 1, price: 70, total: 70 },
    { name: 'بيبسي كانز', unitName: 'قطعة', qty: 1, price: 12, total: 12, notes: 'بارد جداً' },
  ];

  it('merges strictly identical rows while keeping different units or notes separate', () => {
    const merged = consolidateReceiptItems(duplicateItems, { currency: 'EGP' });
    expect(merged).toHaveLength(4);
    expect(merged[0]).toMatchObject({
      name: 'بيبسي كانز',
      unitName: 'قطعة',
      qty: 2,
      price: 12,
      lineDiscount: 2,
      total: 22,
      serials: ['SN-1', 'SN-2'],
    });
    expect(merged[1].name).toBe('شيبسي عائلي');
    expect(merged[2].unitName).toBe('كرتونة');
    expect(merged[3].notes).toBe('بارد جداً');
  });

  it('keeps rows separate on printed receipt when toggle is off and merges when toggle is on', () => {
    const twoSameItems = [
      { name: 'بيبسي كانز', unitName: 'قطعة', qty: 1, price: 12, total: 12 },
      { name: 'بيبسي كانز', unitName: 'قطعة', qty: 1, price: 12, total: 12 },
    ];

    const unmergedDoc = buildReceiptDocument({
      pageSize: 'receipt',
      settings: { printMergeIdenticalReceiptItems: false, printNumberFormat: 'english' },
      documentLabel: 'إيصال بيع',
      documentNumber: 'INV-261208-0001',
      items: twoSameItems,
      subtotal: 24,
      discount: 0,
      taxAmount: 0,
      total: 24,
    });
    expect((unmergedDoc.html.match(/بيبسي كانز/g) || []).length).toBe(2);

    const mergedDoc = buildReceiptDocument({
      pageSize: 'receipt',
      settings: { printMergeIdenticalReceiptItems: true, printNumberFormat: 'english' },
      documentLabel: 'إيصال بيع',
      documentNumber: 'INV-261208-0001',
      items: twoSameItems,
      subtotal: 24,
      discount: 0,
      taxAmount: 0,
      total: 24,
    });
    expect((mergedDoc.html.match(/بيبسي كانز/g) || []).length).toBe(1);
    expect(mergedDoc.html).toContain('>2<');

    const saleStub = {
      id: '1',
      docNo: 'INV-261208-0001',
      items: twoSameItems,
      subTotal: 24,
      discount: 0,
      taxAmount: 0,
      total: 24,
      paidAmount: 24,
      paymentType: 'cash',
    } as unknown as Sale;
    const hwMerged = formatSaleForHardwarePrinter(saleStub, {
      settings: { printMergeIdenticalReceiptItems: true, receiptWidthMm: 80 },
    });
    expect((hwMerged.match(/بيبسي كانز/g) || []).length).toBe(1);
    expect(hwMerged).toContain('2 x 12.00');
  });
});

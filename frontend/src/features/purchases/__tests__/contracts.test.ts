import { expect, test, describe } from 'vitest';
import { buildPurchasePayload, buildPurchaseUpdatePayload, PurchaseDraftItem } from '../contracts';
import { purchaseHeaderSchema } from '../schemas/purchase.schema';

describe('Purchase Contracts - buildPurchasePayload', () => {
  const defaultValues = {
    supplierId: '1',
    supplierInvoiceNo: 'SUP-100',
    paymentType: 'credit' as const,
    branchId: 'br1',
    locationId: 'loc1',
    note: '',
    requiredDate: '2026-07-15T00:00:00.000Z',
    currency: 'EGP',
    companyName: '',
    contactId: null,
    shippingAddressId: null,
    costCenterId: null,
    projectId: null,
    termsTemplate: '',
    discount: 0,
    freight: 0,
  };

  test('should retain locationId and categoryId in items', () => {
    const items: PurchaseDraftItem[] = [
      {
        productId: '10',
        name: 'زيت كريستال',
        qty: 5,
        cost: 100,
        total: 500,
        unitName: 'Piece',
        unitMultiplier: 1,
        locationId: 5, // المخزن المختار يدويًا
        categoryId: 2,
      }
    ];

    const payload = buildPurchasePayload(defaultValues, items, 14, false, 2);
    
    expect(payload.items[0].locationId).toBe(5);
    expect(payload.items[0].categoryId).toBe(2);
  });

  test('should map undefined locationId and categoryId to undefined (no unintended 0, NaN, or null)', () => {
    const items: PurchaseDraftItem[] = [
      {
        productId: '11',
        name: 'صنف بدون مخزن',
        qty: 1,
        cost: 50,
        total: 50,
        unitName: 'Piece',
        unitMultiplier: 1,
      }
    ];

    const payload = buildPurchasePayload(defaultValues, items, 14, false, 2);
    
    expect(payload.items[0].locationId).toBeUndefined();
    expect(payload.items[0].categoryId).toBeUndefined();
  });
  
  // INV-LANDED-COST-ALLOCATION: freight entered on the invoice must reach
  // the backend as landedCosts, so createPurchase allocates it to item
  // cost at posting (invoice 100 + freight 20 posts inventory 120).
  test('should send freight as landedCosts with the invoice supplier as vendor', () => {
    const items: PurchaseDraftItem[] = [
      { productId: '10', name: 'صنف', qty: 1, cost: 100, total: 100, unitName: 'Piece', unitMultiplier: 1 },
    ];

    const payload = buildPurchasePayload({ ...defaultValues, freight: 20 }, items, 0, false, 2);

    expect(payload.landedCosts).toEqual({
      allocationMethod: 'value',
      costs: [{ costType: 'freight', description: 'شحن', amount: 20, vendorId: 1 }],
    });
  });

  test('should send no landedCosts when freight is zero', () => {
    const items: PurchaseDraftItem[] = [
      { productId: '10', name: 'صنف', qty: 1, cost: 100, total: 100, unitName: 'Piece', unitMultiplier: 1 },
    ];

    const payload = buildPurchasePayload({ ...defaultValues, freight: 0 }, items, 0, false, 2);

    expect('landedCosts' in payload).toBe(false);
  });

  test('should coerce a string freight value to a number', () => {
    const items: PurchaseDraftItem[] = [
      { productId: '10', name: 'صنف', qty: 1, cost: 100, total: 100, unitName: 'Piece', unitMultiplier: 1 },
    ];

    const payload = buildPurchasePayload({ ...defaultValues, freight: '20' as unknown as number }, items, 0, false, 2);

    expect(payload.landedCosts).toEqual({
      allocationMethod: 'value',
      costs: [{ costType: 'freight', description: 'شحن', amount: 20, vendorId: 1 }],
    });
  });

  test('should parse string locationId and categoryId to numbers', () => {
    const items: PurchaseDraftItem[] = [
      {
        productId: '12',
        name: 'صنف',
        qty: 1,
        cost: 50,
        total: 50,
        unitName: 'Piece',
        unitMultiplier: 1,
        locationId: '100',
        categoryId: '200',
      }
    ];

    const payload = buildPurchasePayload(defaultValues, items, 14, false, 2);
    
    expect(payload.items[0].locationId).toBe(100);
    expect(payload.items[0].categoryId).toBe(200);
  });

  // INV-PURCHASE-CONFIRM-STALE-DRAFT: bonusQty was dropped while
  // building the payload, so a bonus line saved without its bonus on
  // both create and edit.
  test('should send bonusQty on create and update, omit when zero', () => {
    const items: PurchaseDraftItem[] = [
      { productId: '10', name: 'صنف', qty: 10, cost: 540, total: 5400, unitName: 'كرتونة', unitMultiplier: 12, bonusQty: 1 },
      { productId: '11', name: 'صنف', qty: 2, cost: 50, total: 100, unitName: 'علبة', unitMultiplier: 1, bonusQty: 0 },
    ];
    const payload = buildPurchasePayload(defaultValues, items, 0, false, 2);
    expect(payload.items[0].bonusQty).toBe(1);
    expect(payload.items[1].bonusQty).toBeUndefined();

    const update = buildPurchaseUpdatePayload(
      { supplierId: 1, taxRate: 0, pricesIncludeTax: false, branchId: 1, locationId: 1 } as never,
      {
        paymentType: 'credit', discount: 0, note: '', editReason: 'تصحيح', managerPin: '',
        items: [{ productId: '10', qty: 10, cost: 540, unitName: 'كرتونة', unitMultiplier: 12, bonusQty: 2 }],
      },
      2,
    );
    expect(update.items[0].bonusQty).toBe(2);
  });

  test('supplier invoice number + confirmations reach create and update payloads', () => {
    const items: PurchaseDraftItem[] = [
      { productId: '10', name: 'صنف', qty: 1, cost: 100, total: 100, unitName: 'Piece', unitMultiplier: 1 },
    ];
    const cash = buildPurchasePayload(
      { ...defaultValues, paymentType: 'cash', supplierInvoiceNo: '', confirmedNoSupplierInvoiceNo: true, confirmedDuplicateWarning: true },
      items, 0, false, 2,
    );
    expect(cash.supplierInvoiceNo).toBeUndefined();
    expect(cash.confirmedNoSupplierInvoiceNo).toBe(true);
    expect(cash.confirmedDuplicateWarning).toBe(true);

    const update = buildPurchaseUpdatePayload(
      { supplierId: 1, supplierInvoiceNo: 'SUP-100', taxRate: 0, pricesIncludeTax: false, branchId: 1, locationId: 1 } as never,
      {
        paymentType: 'credit', discount: 0, note: '', editReason: 'تصحيح', managerPin: '',
        items: [{ productId: '10', qty: 1, cost: 100, unitName: 'Piece', unitMultiplier: 1 }],
      },
      2,
    );
    expect(update.supplierInvoiceNo).toBe('SUP-100');
  });

  test('header schema allows credit and cash without a number only when explicitly confirmed', () => {
    const base = { supplierId: '1', discount: 0, freight: 0, branchId: '', locationId: '', note: '' };
    expect(purchaseHeaderSchema.safeParse({ ...base, paymentType: 'credit', supplierInvoiceNo: '' }).success).toBe(false);
    expect(
      purchaseHeaderSchema.safeParse({ ...base, paymentType: 'credit', supplierInvoiceNo: '', confirmedNoSupplierInvoiceNo: true }).success,
    ).toBe(true);
    expect(purchaseHeaderSchema.safeParse({ ...base, paymentType: 'credit', supplierInvoiceNo: 'SUP-1' }).success).toBe(true);
    expect(purchaseHeaderSchema.safeParse({ ...base, paymentType: 'cash', supplierInvoiceNo: '' }).success).toBe(false);
    expect(
      purchaseHeaderSchema.safeParse({ ...base, paymentType: 'cash', supplierInvoiceNo: '', confirmedNoSupplierInvoiceNo: true }).success,
    ).toBe(true);
  });

  // INV-FE2-FRONTEND-BOOK-DIGITS: discount/freight round at the passed
  // book digits — a KWD (3dp) discount of 100.125 keeps its third
  // decimal at digits 3 and rounds to 100.13 at digits 2. The old code
  // hardcoded toFixed(2), so a 3-decimal tenant's discount lost a fils
  // before the payload ever reached the backend.
  test('should round discount and freight at the passed book digits (KWD 3dp)', () => {
    const items: PurchaseDraftItem[] = [
      { productId: '10', name: 'صنف', qty: 1, cost: 100, total: 100, unitName: 'Piece', unitMultiplier: 1 },
    ];

    const kwd = buildPurchasePayload({ ...defaultValues, currency: 'KWD', discount: 100.125, freight: 100.125 }, items, 0, false, 3);
    expect(kwd.discount).toBe(100.125);
    expect(kwd.landedCosts?.costs[0]?.amount).toBe(100.125);

    const egp = buildPurchasePayload({ ...defaultValues, currency: 'EGP', discount: 100.125, freight: 100.125 }, items, 0, false, 2);
    expect(egp.discount).toBe(100.13);
    expect(egp.landedCosts?.costs[0]?.amount).toBe(100.13);
  });
});

export interface SaleItem {
  id: string;
  productId: string;
  name: string;
  nameEn?: string;
  name_en?: string;
  /* INV-INVOICE-PARITY-A4-ITEM-CODE-1: the item code printed on the A4
   * invoice — the product's manually-entered style_code, falling back
   * to its barcode — and the product's category name. Both come from
   * the getSaleById detail join only; the list path carries neither. */
  productCode?: string;
  product_code?: string;
  categoryName?: string;
  category_name?: string;
  qty: number;
  price: number;
  originalPrice?: number;
  offerDiscount?: number;
  offerName?: string;
  /* INV-POS-LINE-DISCOUNT: the per-line TOTAL discount stored in
   * sale_items.line_discount (0 on rows that carry none). */
  lineDiscount?: number;
  total: number;
  unitName: string;
  unitMultiplier: number;
  cost: number;
  priceType: string;
  notes?: string;
  modifiers?: Array<{
    productId?: string | number;
    name: string;
    qty: number;
    price?: number;
  }>;
  serials?: string[];
}

export interface SalePayment {
  id?: string;
  paymentChannel: string;
  amount: number;
  appliedAmount?: number;
  accountExcessAmount?: number;
}

/** INV-POS-OVERPAYMENT-ACCOUNT-ALLOCATION frozen snapshot (migration 0392). */
export interface CustomerBalanceSnapshot {
  version: 1;
  disposition: "change" | "account";
  priorBalance: number;
  priorStoreCredit: number;
  invoiceTotal: number;
  paidNow: number;
  storeCreditUsed: number;
  appliedToInvoice: number;
  appliedToPriorBalance: number;
  newStoreCredit: number;
  accountExcess: number;
  cashChange: number;
  endingBalance: number;
  endingStoreCredit: number;
  cancelledReallocation?: {
    appliedToPriorBalance: number;
    newStoreCredit: number;
    endingBalance: number;
    endingStoreCredit: number;
  };
  cancelled?: {
    keptOnAccountAmount: number;
    endingBalance: number;
    endingStoreCredit: number;
  };
}

export interface SaleLinkedReturn {
  id: string;
  docNo: string;
  createdAt: string | null;
  total: number;
  settlementMode?: string | null;
  refundMethod?: string | null;
}

export interface Sale {
  id: string;
  docNo: string;
  customerId: string;
  customerName: string;
  customerPhone?: string;
  customerAddress?: string;
  customerPreviousBalance?: number | null;
  customerCurrentBalance?: number | null;
  customerBalanceSnapshot?: CustomerBalanceSnapshot | null;
  accountExcessAmount?: number;
  paymentType: string;
  paymentChannel: string;
  subTotal: number;
  discount: number;
  taxRate: number;
  taxAmount: number;
  pricesIncludeTax: boolean;
  total: number;
  paidAmount: number;
  remaining?: number;
  // Set when the sale belongs to a van trip; dashboard hides Edit (server guard authoritative).
  vanTripId?: number | string | null;
  tenderedAmount?: number;
  changeAmount?: number;
  storeCreditUsed?: number;
  deliveryFee?: number;
  orderType?: string;
  tableNumber?: string;
  deliveryRepId?: number | string | null;
  deliveryRepName?: string | null;
  collectionStatus?: string | null;
  deliveryStatus?: string | null;
  payments?: SalePayment[];
  linkedReturns?: SaleLinkedReturn[];
  status: string;
  note: string;
  createdBy: string;
  createdByName?: string;
  cashierName?: string;
  branchId: string;
  branchName: string;
  locationId: string;
  locationName: string;
  date: string;
  createdAt?: string;
  items: SaleItem[];
  cart?: any[];
}

export interface PurchaseItem {
  id: string;
  productId: string;
  name: string;
  qty: number;
  bonusQty?: number;
  cost: number;
  total: number;
  unitName: string;
  unitMultiplier: number;
  receivedQty?: number;
  purchaseOrderItemId?: string | number | null;
  locationId?: string;
  categoryId?: string;
  batchNumber?: string;
}

export interface Purchase {
  id: string;
  docNo: string;
  supplierId: string;
  supplierName: string;
  paymentType: string;
  cashSource?: string;
  supplierInvoiceNo?: string;
  amendedFromPurchaseId?: string;
  subTotal: number;
  discount: number;
  taxRate: number;
  taxAmount: number;
  pricesIncludeTax: boolean;
  total: number;
  note: string;
  status: string;
  lifecycleStatus?: string;
  matchedStatus?: string;
  purchaseOrderId?: string | number | null;
  poDocNo?: string | null;
  createdBy: string;
  branchId: string;
  branchName: string;
  locationId: string;
  locationName: string;
  date: string;
  items: PurchaseItem[];
  attachments?: any[];
}

export interface ReturnRecord {
  id: string;
  docNo: string;
  returnType?: string;
  type?: string;
  invoiceId?: string;
  invoiceDocNo?: string;
  partyName?: string;
  customerName?: string;
  supplierName?: string;
  orderType?: string;
  productId?: string;
  productName: string;
  qty: number;
  total: number;
  tipRelief?: number;
  courierRelief?: number;
  refundTotal?: number;
  note: string;
  createdAt?: string;
  date?: string;
  settlementMode?: string;
  refundMethod?: string;
  /** INV-SALE-RETURN-CASH-ONLY: per-tender refund legs as stored
   *  on the document (a single cash leg for the full refund), so
   *  the dialog shows the cash the cashier hands over from the
   *  drawer. Absent on old documents.
   *  NOTE: this is the RESOLVED ReturnRecord — '@/types/domain'
   *  resolves to domain.ts, which re-exports this file
   *  (domain-models/transactions-core). The same field also lives
   *  in domain/transactions.ts (P2's original edit), but that copy
   *  is shadowed by this file and never reaches the component. */
  refundAllocations?: Array<{ tender: string; amount: number }>;
  createdBy?: string;
  createdByName?: string;
  items?: {
    productId: string;
    productName: string;
    qty: number;
    total: number;
  }[];
}

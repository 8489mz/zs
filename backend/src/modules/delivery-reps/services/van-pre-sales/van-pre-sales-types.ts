import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import type { VanLoadReservedHold } from '../van-load-availability.helper';

export interface PreSalesCatalogItem {
  id: number;
  name: string;
  barcode: string | null;
  stockQty: number;
  warehouseStock?: number;
  reservedQty: number;
  warehouseReserved?: number;
  availableQty: number;
  warehouseAvailable?: number;
  /** Orders still holding part of the reserved qty (display only — see the helper). */
  reservedHolds?: VanLoadReservedHold[];
  // Pack 4: the warehouse catalog carries the retail price only, for
  // every caller. Cost, wholesale, credit and consumer prices are
  // never selected or returned by this slice; the server prices the
  // order from the product row at booking time.
  retailPrice: number;
  supplierId?: number | null;
  supplierName?: string | null;
  categoryId?: number | null;
  categoryName?: string | null;
  packagingUnit?: { name: string; multiplier: number } | null;
  packagingUnits?: Array<{ name: string; multiplier: number; isSaleUnitDefault?: boolean }>;
  units: Array<{
    id: number;
    name: string;
    multiplier: number;
    isBaseUnit: boolean;
    isSaleUnitDefault: boolean;
    isBase?: boolean;
    isSaleDefault?: boolean;
  }>;
  activeOffers: Array<{
    id: number;
    offerType: string;
    value: number;
    minQty: number;
    startDate: string | null;
    endDate: string | null;
  }>;
  offers?: Array<{
    id: number;
    offerType: string;
    value: number;
    minQty: number;
  }>;
}

/**
 * INV-DTO-DELIVERY-REPS-58 (D3): the driver pre-sales order payload
 * was an interface, so the global pipe did nothing for it — it is now
 * a class. customerId is optional: the service interface it replaces
 * had it optional, the service resolves a customer by name when it is
 * absent, and an existing spec (van-pre-sales-customer-attribution)
 * constructs an order without it — so the boundary must not narrow
 * the service's contract. paymentMethod is the cash/credit union the
 * caller always sends. The per-item qty AND quantity are both
 * accepted (the service reads qty ?? quantity and explicitly
 * rejects qty <= 0 lines, so neither carries a Min). unitPrice is
 * accepted for wire compatibility and IGNORED: the server prices
 * every line from the product row and its offers.
 */
export class PreSalesOrderItemDto {
  @IsInt()
  @Min(1)
  productId!: number;

  @IsOptional()
  @IsNumber()
  qty?: number;

  @IsOptional()
  @IsNumber()
  quantity?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  unitId?: number;

  @IsOptional()
  @IsString()
  unitName?: string;

  @IsOptional()
  @IsNumber()
  unitMultiplier?: number;

  @IsOptional()
  @IsNumber()
  unitPrice?: number;
}

export class CreatePreSalesOrderDto {
  @IsString()
  clientTxId!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  customerId?: number;

  @IsOptional()
  @IsString()
  customerName?: string;

  @IsOptional()
  @IsString()
  customerPhone?: string;

  @IsOptional()
  @IsString()
  customerAddress?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  warehouseLocationId?: number;

  @IsIn(['cash', 'credit'])
  paymentMethod!: 'cash' | 'credit';

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PreSalesOrderItemDto)
  items!: PreSalesOrderItemDto[];

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  deliveryDate?: string;
}

export type ListWarehouseCatalogQuery = { search?: string; categoryId?: number; limit?: number; offset?: number };

export type ListPreSalesOrdersFilters = {
  repId?: number;
  customerId?: number;
  status?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  limit?: number;
  offset?: number;
};

export type ConsolidatePreSalesOrdersPayload = {
  orderIds: number[];
  // F18 (trial problem 30): the admin dialog sends `deliveryRepId`
  // (FE van-sales-presales.ts posts it verbatim); older callers send
  // `targetRepId`. Either names the target rep; at least one is required.
  targetRepId?: number;
  deliveryRepId?: number;
  sourceWarehouseId?: number;
  notes?: string;
};

export type ConvertPreSalesOrderPayload = {
  paymentType?: 'cash' | 'credit';
  /** Alias the admin dialog sends; paymentType wins when both arrive. */
  paymentMethod?: 'cash' | 'credit';
  paidAmount?: number;
  notes?: string;
};

export type DeliverPreSalesOrderPayload = {
  /** Open trip of the assigned rep; resolved from the rep when omitted. */
  tripId?: number;
  /** Actual tender at the door, recorded on the order and the sale. */
  paymentMethod: 'cash' | 'card' | 'instapay' | 'wallet' | 'credit';
  /** Actual amount paid at the door; defaults to the delivered total (0 on credit). */
  paidAmount?: number;
  /**
   * Per-line door outcome in the order line's sold unit. Omitted =
   * full delivery of every line. When present, every order line must
   * be named exactly once (by salesOrderItemId, or productId when the
   * product appears on one line only) and delivered + rejected must
   * equal the ordered quantity.
   */
  items?: Array<{
    salesOrderItemId?: number;
    productId?: number;
    deliveredQty: number;
    rejectedQty?: number;
  }>;
  notes?: string;
};

export type DeliverPreSalesOrderResult = {
  ok: boolean;
  orderId: number;
  orderNumber: string;
  status: 'delivered' | 'partially_delivered' | 'door_rejected';
  saleId: number | null;
  docNo: string | null;
  deliveredTotal: number;
  paidAmount: number;
  paymentMethod: string;
};

export type ListWarehouseCatalogResult = {
  ok?: boolean;
  items: PreSalesCatalogItem[];
  products?: PreSalesCatalogItem[];
  total: number;
  targetWarehouseId?: number | null;
};

export type CreatePreSalesOrderResult = {
  ok: boolean;
  orderId: number;
  orderNumber: string;
  totalAmount: number;
  itemsCount: number;
};

export type ApprovePreSalesOrderResult = { ok: boolean; status: string };

export type RejectPreSalesOrderResult = { ok: boolean; status: string };

export type ConsolidatePreSalesOrdersResult = {
  ok: boolean;
  requisitionId: number;
  docNo: string;
  /** Same number as docNo, under the name the admin toast reads. */
  requisitionDocNo: string;
  consolidatedOrdersCount: number;
  itemsCount: number;
  /** Same count as itemsCount, under the name the admin toast reads. */
  totalDistinctItems: number;
  targetRepId: number;
  targetRepName: string;
  /** One requisition per source warehouse; requisitionId/docNo are the first. */
  requisitionIds: number[];
  docNos: string[];
};

export type ConvertPreSalesOrderResult = {
  ok: boolean;
  orderId: number;
  /** Real order number, under the name the admin toast reads. */
  orderNumber: string;
  saleId: number;
  docNo: string | null;
  /** Same number as docNo, under the name the admin toast reads. */
  invoiceDocNo: string | null;
  totalAmount: number;
};

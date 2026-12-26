import type { VanLoadReservedHold } from '../../api/van-sales.api';

export interface AdminReviewLine {
  productId: number;
  productName: string;
  barcode?: string;
  unit?: string;
  isWeight?: boolean;
  packagingUnit?: { name: string; multiplier: number };
  requestedQty: number;
  requestedCartons?: number;
  requestedPieces?: number;
  requestedPackingText?: string;
  approvedQty: number;
  approvedCartons?: number;
  approvedPieces?: number;
  packingText?: string;
  warehouseAvailQty: number;
  /** On-hand qty at the source warehouse (Money-5: the first of the three labelled numbers). */
  onHandQty?: number;
  /** Reserved qty at the source warehouse. */
  reservedQty?: number;
  /** Orders still holding part of the reserved qty (display only). */
  reservedHolds?: VanLoadReservedHold[];
  warehouseStocks?: { warehouseId: number; warehouseName: string; qty: number }[];
  /** Qty already returned to the warehouse via linked reversal documents. */
  returnedQty?: number;
}

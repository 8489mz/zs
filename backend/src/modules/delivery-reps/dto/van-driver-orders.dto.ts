import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Min,
  ValidateNested,
  MaxLength,
} from 'class-validator';
import { CountedStockDto, PerDayCashDto } from './van-trips.dto';

/**
 * INV-DTO-DELIVERY-REPS-58 (D3): driver order / trip / sale DTOs.
 * Ranges mirror the service throws exactly, and the service stays
 * the backstop for every cross-field rule:
 * - executeSale items carry NO min-size and NO Min on qty: the
 *   service never throws on an empty list and SKIPS qty <= 0 lines.
 *   unitPrice / lineDiscount carry no Min either (lineDiscount is
 *   clamped with Math.max(0, ...) in the service; unitPrice is
 *   resolved by the service against the system-authorized price).
 *   CREDIT_REQUIRES_CUSTOMER stays in the service.
 * - executeSale paidAmount carries Min(0) (negative refused at the
 *   edge); presence and equality to the net cash due stay in the
 *   service, which is the backstop for direct callers and the
 *   offline sync replay.
 * - submitFieldReturn.saleId is REQUIRED even though the controller
 *   type marks it optional: the service throws
 *   RETURN_REQUIRES_SALE_ID without it, and the real caller always
 *   sends it. Its items carry ArrayMinSize(1) (EMPTY_RETURN_ITEMS),
 *   qty IsPositive (INVALID_RETURN_QTY), unitPrice Min(0)
 *   (INVALID_RETURN_PRICE).
 * - recordCollection.amount is IsPositive (INVALID_AMOUNT for <= 0);
 *   the tenant money-digits precision check stays in the service.
 * - executeDamagedSwap has NO tripId in the body: the caller passes
 *   tripId as the URL param only. damagedQty / replacementQty are
 *   IsPositive (INVALID_QUANTITY).
 * - settleTrip keeps supervisorPin / supervisorOverridePin optional
 *   for older phone builds — the slice ignores them (no PIN is read
 *   or verified on the driver settle path anymore) instead of
 *   turning a missing PIN into a 400. chargeStockVarianceToRep
 *   stays an optional boolean so older phone builds keep sending it
 *   without a 400 (the service ignores a driver-supplied value; the
 *   rep never decides whether his own shortage is charged or
 *   waived).
 * - submitTripSettlement has NO frontend caller in the tree; its DTO
 *   mirrors the controller type exactly (no countedStock, no
 *   supervisor PIN fields, no activeVisitCustomerId).
 * - clientTxId is REQUIRED on the three van posting paths (field
 *   sale, field collection, trip settlement incl. submit-settlement):
 *   the rep UI mints a stable id per attempt (retry reuses it, so a
 *   lost response never double-posts) and a request without one is
 *   refused 400 at the pipe instead of posting un-deduplicatable
 *   money. Field return / damaged swap keep it optional (outside
 *   this package's closed scope).
 */
export class OpenTripItemDto {
  @IsInt()
  @Min(1)
  productId!: number;

  @IsNumber()
  qty!: number;
}

export class OpenTripDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  sourceWarehouseId?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OpenTripItemDto)
  items?: OpenTripItemDto[];

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsNumber()
  startOdometer?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  vehicleId?: number;

  // Device clock instant (ISO) for the skew check at trip open.
  @IsOptional()
  @IsString()
  deviceTime?: string;
}

export class SettleTripDriverDto {
  @IsInt()
  @Min(1)
  tripId!: number;

  @IsNumber()
  @Min(0)
  countedCash!: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PerDayCashDto)
  perDayCash?: PerDayCashDto[];

  @IsOptional()
  @IsNumber()
  endOdometer?: number;

  @IsBoolean()
  unloadRemainingToWarehouse!: boolean;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CountedStockDto)
  countedStock?: CountedStockDto[];

  @IsOptional()
  @IsBoolean()
  chargeStockVarianceToRep?: boolean;

  @IsOptional()
  @IsBoolean()
  nightStockApproved?: boolean;

  @IsOptional()
  @IsBoolean()
  deferStockCount?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  activeVisitCustomerId?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsString()
  @IsNotEmpty()
  clientTxId!: string;

  @IsOptional()
  @IsString()
  supervisorPin?: string;

  @IsOptional()
  @IsString()
  supervisorOverridePin?: string;
}

export class DeferredReturnStockDto {
  @IsInt()
  @Min(1)
  productId!: number;

  @IsNumber()
  @Min(0)
  qty!: number;
}

export class ResolveDeferredStockCountDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CountedStockDto)
  countedStock!: CountedStockDto[];

  @IsIn(['keep', 'return_all', 'return_part'])
  returnMode!: 'keep' | 'return_all' | 'return_part';

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DeferredReturnStockDto)
  returnStock?: DeferredReturnStockDto[];
}

export class SubmitTripSettlementDto {
  @IsInt()
  @Min(1)
  tripId!: number;

  @IsNumber()
  @Min(0)
  countedCash!: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PerDayCashDto)
  perDayCash?: PerDayCashDto[];

  @IsOptional()
  @IsNumber()
  endOdometer?: number;

  @IsBoolean()
  unloadRemainingToWarehouse!: boolean;

  @IsString()
  @IsNotEmpty()
  clientTxId!: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class ExecuteSaleItemDto {
  @IsInt()
  @Min(1)
  productId!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  unitId?: number;

  @IsNumber()
  qty!: number;

  @IsOptional()
  @IsNumber()
  unitPrice?: number;

  @IsOptional()
  @IsString()
  unitName?: string;

  @IsOptional()
  @IsNumber()
  unitMultiplier?: number;

  @IsOptional()
  @IsBoolean()
  isBonus?: boolean;

  @IsOptional()
  @IsString()
  bonusReason?: string;

  @IsOptional()
  @IsNumber()
  originalPrice?: number;

  @IsOptional()
  @IsNumber()
  lineDiscount?: number;
}

export class PackagingBreakdownDto {
  @IsOptional()
  @IsNumber()
  cartonsCount?: number;

  @IsOptional()
  @IsNumber()
  piecesCount?: number;

  @IsOptional()
  @IsNumber()
  itemsCount?: number;
}

export class ExecuteSaleDto {
  @IsInt()
  @Min(1)
  tripId!: number;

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

  @IsIn(['cash', 'credit', 'card', 'split', 'instapay', 'vodafone_cash'])
  paymentMethod!: 'cash' | 'credit' | 'card' | 'split' | 'instapay' | 'vodafone_cash';

  @IsOptional()
  @IsNumber()
  @Min(0)
  paidAmount?: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ExecuteSaleItemDto)
  items!: ExecuteSaleItemDto[];

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsNumber()
  deliveryGpsLat?: number;

  @IsOptional()
  @IsNumber()
  deliveryGpsLng?: number;

  @IsOptional()
  @IsIn(['timeout', 'denied', 'unavailable'])
  gpsMissingReason?: 'timeout' | 'denied' | 'unavailable';

  @IsOptional()
  @IsString()
  deliveryProofPhoto?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => PackagingBreakdownDto)
  packagingBreakdown?: PackagingBreakdownDto;

  @IsString()
  @IsNotEmpty()
  clientTxId!: string;

  @IsOptional()
  @IsNumber()
  cashDiscountAmount?: number;

  // The signed prices the phone priced the cart with. Unparsable or
  // forged content counts as absent (van-price-proof).
  @IsOptional()
  @IsString()
  @MaxLength(2_000_000)
  priceProof?: string;

  // INV-DRIVER-EXECUTE-SALE-TOTALS: client-computed display echoes —
  // the driver checkout always sends the cart subtotal and the
  // invoice discount total (useVanSale onConfirmCheckout). The
  // service recomputes totals from the items server-side and never
  // reads these, so they are accepted and ignored.
  @IsOptional()
  @IsNumber()
  subtotal?: number;

  @IsOptional()
  @IsNumber()
  discount?: number;

  @IsOptional()
  @IsString()
  supervisorOverridePin?: string;

  @IsOptional()
  @IsString()
  supervisorOverrideReason?: string;

  @IsOptional()
  @IsString()
  transferReference?: string;

  @IsOptional()
  @IsString()
  transferReceiptUrl?: string;

  @IsOptional()
  @IsString()
  recipientName?: string;

  @IsOptional()
  @IsString()
  recipientPhone?: string;

  @IsOptional()
  @IsString()
  recipientRole?: string;

  @IsOptional()
  @IsString()
  recipientSignature?: string;

  @IsOptional()
  @IsString()
  offlineCreatedAt?: string;

  @IsOptional()
  @IsString()
  visitStartedAt?: string;
}

export class RecordCollectionDto {
  @IsInt()
  @Min(1)
  tripId!: number;

  @IsInt()
  @Min(1)
  customerId!: number;

  @IsNumber()
  @IsPositive()
  amount!: number;

  @IsOptional()
  @IsIn(['cash', 'instapay', 'vodafone_cash', 'bank_transfer'])
  paymentMethod?: 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer';

  @IsOptional()
  @IsString()
  transferReference?: string;

  @IsOptional()
  @IsString()
  transferReceiptUrl?: string;

  @IsOptional()
  @IsString()
  supervisorOverridePin?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsNumber()
  gpsLat?: number;

  @IsOptional()
  @IsNumber()
  gpsLng?: number;

  @IsString()
  @IsNotEmpty()
  clientTxId!: string;

  @IsOptional()
  @IsString()
  offlineCreatedAt?: string;

  // INV-VAN-DUPLICATE-COLLECTION-WARNING: set only after the rep
  // confirmed the same-customer/same-amount/same-day warning.
  @IsOptional()
  @IsBoolean()
  confirmDuplicateCollection?: boolean;
}

// INV-VAN-QUARANTINED-DUPLICATE-RESOLUTION: close a quarantined
// offline collection ONLY when the server proves the same
// customer/amount/channel was already recorded after the offline
// instant; supervisor secret + mandatory reason, no new money.
export class ResolveQuarantinedDuplicateDto {
  @IsString()
  @IsNotEmpty()
  clientTxId!: string;

  @IsInt()
  @Min(1)
  customerId!: number;

  @IsNumber()
  @IsPositive()
  amount!: number;

  @IsOptional()
  @IsIn(['cash', 'instapay', 'vodafone_cash', 'bank_transfer'])
  paymentMethod?: 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer';

  @IsString()
  @IsNotEmpty()
  offlineCreatedAt!: string;

  // Owner decision 2026-12-30: no supervisor/PIN before settlement;
  // the rep declares, admin reviews after. Kept optional for old clients.
  @IsOptional()
  @IsString()
  supervisorPassword?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsString()
  offlineDocNo?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  tripId?: number;

  @IsOptional()
  @IsString()
  transferReference?: string;

  @IsOptional()
  @IsIn(['close_duplicate', 'post_second'])
  mode?: 'close_duplicate' | 'post_second';

  @IsOptional()
  @IsInt()
  @Min(1)
  matchedPaymentId?: number;
}

export class DecideQuarantineResolutionDto {
  @IsIn(['confirm', 'reject'])
  decision!: 'confirm' | 'reject';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class ExecuteDamagedSwapDto {
  // P1-02: the customer and the original sale are REQUIRED — the
  // swap is proven against that invoice before any sound stock is
  // dispensed (service re-validates the linkage in-tenant).
  @IsInt()
  @Min(1)
  customerId!: number;

  @IsInt()
  @Min(1)
  saleId!: number;

  @IsInt()
  @Min(1)
  damagedProductId!: number;

  @IsNumber()
  @IsPositive()
  damagedQty!: number;

  @IsOptional()
  @IsString()
  damageReason?: string;

  @IsInt()
  @Min(1)
  replacementProductId!: number;

  @IsNumber()
  @IsPositive()
  replacementQty!: number;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  clientTxId?: string;
}

export class FieldReturnItemDto {
  @IsInt()
  @Min(1)
  productId!: number;

  @IsNumber()
  @IsPositive()
  qty!: number;

  @IsNumber()
  @Min(0)
  unitPrice!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  saleItemId?: number;

  @IsOptional()
  @IsNumber()
  unitMultiplier?: number;

  @IsOptional()
  @IsString()
  unitName?: string;
}

export class SubmitFieldReturnDto {
  @IsInt()
  @Min(1)
  tripId!: number;

  @IsInt()
  @Min(1)
  customerId!: number;

  @IsInt()
  @Min(1)
  saleId!: number;

  // INV-VAN-PAYMENT-REVERSAL-AUDIT: return reason is OPTIONAL
  // (owner 2026-12-26) — mandatory only for money reversals.
  @IsOptional()
  @IsIn(['damaged', 'expired', 'manufacturing_defect', 'stagnant', 'order_mismatch', 'customer_request'])
  returnReason?: 'damaged' | 'expired' | 'manufacturing_defect' | 'stagnant' | 'order_mismatch' | 'customer_request';

  @IsOptional()
  @IsIn(['credit', 'cash', 'account'])
  refundMethod?: 'credit' | 'cash' | 'account';

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => FieldReturnItemDto)
  items!: FieldReturnItemDto[];

  @IsOptional()
  @IsString()
  notes?: string;

  // INV-VAN-OFFLINE-PAYLOAD-PARITY: the offline outbox identity of
  // this return, same shape as ExecuteSaleDto/RecordCollectionDto
  // clientTxId. Persisted on van_field_returns.client_tx_id
  // (migration 2040000000361); a retry with the same id returns
  // the original return instead of recording a second one.
  @IsOptional()
  @IsString()
  clientTxId?: string;

  @IsOptional()
  @IsString()
  offlineCreatedAt?: string;
}

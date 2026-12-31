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
  IsString,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

/**
 * INV-DTO-DELIVERY-REPS-58 (D3): admin trip / fleet / requisition
 * DTOs. PerDayCashDto and CountedStockDto are shared with the driver
 * settle DTOs (same per-day split shape, INV-VAN-DAILY-SPLIT-
 * SETTLEMENT). Ranges mirror the service throws: countedCash and
 * countedQty carry Min(0) — a negative counted amount is rejected
 * at the pipe before it can reach the settle service (the service
 * itself still defaults a missing value to 0 and never throws on a
 * negative one, so the DTO is the gate); review approvedItems is a required
 * array with NO min-size (the service stores it as JSON and tolerates
 * an empty list). AdminRequisitionItemDto whitelists the display
 * fields the admin caller always sends (productName / barcode): the
 * service stores items verbatim, so the extras survive in the stored
 * JSON instead of being dropped. RejectWithReasonDto is shared by the
 * admin return reject, the requisition reject, and the driver
 * transfer reject — all three take only an optional reason.
 *
 * P1 (2026-12-02, supervisor-sweep bugs 1-3): CreateVehicleDto
 * accepts the optional status the fleet form always sends (default
 * 'available' — without it the global pipe rejected every fleet
 * create with VALIDATION_ERROR); AdminRequisitionItemDto whitelists
 * the seven driver-parity display fields the admin requisition
 * caller always sends (unitName / isWeight / packingText / cartons /
 * pieces / cartonMultiplier / packagingUnitName), mirroring
 * LoadRequisitionItemDto (INV-DRIVER-REQUISITION-ITEM-FIELDS) —
 * without them every admin direct-load submit was rejected the same
 * way. Pinned by INV-VAN-DTO-CALLER-PAYLOAD /
 * INV-ADMIN-REQUISITION-ITEM-FIELDS and
 * dto-delivery-reps-admin.spec.ts §2 and §6 (true caller payloads).
 */
export class PerDayCashDto {
  @IsString()
  businessDay!: string;

  @IsNumber()
  @Min(0)
  countedCash!: number;
}

export class CountedStockDto {
  @IsInt()
  @Min(1)
  productId!: number;

  @IsNumber()
  @Min(0)
  countedQty!: number;
}

export class SettleTripAdminDto {
  @IsInt()
  @Min(1)
  repId!: number;

  @IsNumber()
  @Min(0)
  countedCash!: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PerDayCashDto)
  perDayCash?: PerDayCashDto[];

  @IsBoolean()
  unloadRemainingToWarehouse!: boolean;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CountedStockDto)
  countedStock?: CountedStockDto[];

  @IsOptional()
  @IsBoolean()
  nightStockApproved?: boolean;

  @IsOptional()
  @IsBoolean()
  deferStockCount?: boolean;

  @IsOptional()
  @IsString()
  nightStockNotes?: string;

  @IsOptional()
  @IsNumber()
  endOdometer?: number;

  @IsOptional()
  @IsBoolean()
  chargeStockVarianceToRep?: boolean;

  @IsOptional()
  @IsIn(['main_treasury', 'own_shift'])
  cashDestination?: 'main_treasury' | 'own_shift';

  @IsOptional()
  @IsString()
  notes?: string;
}

export class CreateVehicleDto {
  @IsString()
  @IsNotEmpty()
  plateNumber!: string;

  @IsOptional()
  @IsString()
  modelName?: string;

  @IsOptional()
  @IsString()
  vehicleType?: string;

  @IsOptional()
  @IsString()
  vinChassis?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  branchId?: number;

  @IsOptional()
  @IsNumber()
  currentOdometer?: number;

  @IsOptional()
  @IsString()
  fuelType?: string;

  @IsOptional()
  @IsString()
  licenseExpiresAt?: string;

  @IsOptional()
  @IsIn(['available', 'assigned', 'maintenance', 'retired'])
  status?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  assignedRepId?: number;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class UpdateVehicleDto {
  @IsOptional()
  @IsString()
  plateNumber?: string;

  @IsOptional()
  @IsString()
  modelName?: string;

  @IsOptional()
  @IsString()
  vehicleType?: string;

  @IsOptional()
  @IsString()
  vinChassis?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  branchId?: number;

  @IsOptional()
  @IsNumber()
  currentOdometer?: number;

  @IsOptional()
  @IsString()
  fuelType?: string;

  @IsOptional()
  @IsString()
  licenseExpiresAt?: string;

  @IsOptional()
  @IsIn(['available', 'assigned', 'maintenance', 'retired'])
  status?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  assignedRepId?: number | null;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class AssignRepDto {
  @ValidateIf((o) => o.repId !== null)
  @IsInt()
  @Min(1)
  repId!: number | null;

  @IsOptional()
  @IsString()
  shiftName?: string;
}

export class RejectWithReasonDto {
  @IsOptional()
  @IsString()
  reason?: string;
}

export class AdminRequisitionItemDto {
  @IsInt()
  @Min(1)
  productId!: number;

  @IsNumber()
  qty!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  sourceWarehouseId?: number;

  @IsOptional()
  @IsString()
  sourceWarehouseName?: string;

  @IsOptional()
  @IsString()
  productName?: string;

  @IsOptional()
  @IsString()
  barcode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  unitName?: string;

  @IsOptional()
  @IsBoolean()
  isWeight?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  packingText?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  cartons?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  pieces?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  cartonMultiplier?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  packagingUnitName?: string;
}

export class CreateAdminRequisitionDto {
  @IsInt()
  @Min(1)
  repId!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  customerId?: number;
  @IsOptional()
  @IsInt()
  @Min(1)
  sourceWarehouseId?: number;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => AdminRequisitionItemDto)
  items!: AdminRequisitionItemDto[];

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsBoolean()
  dispatchImmediately?: boolean;
}

export class ReviewRequisitionItemDto {
  @IsInt()
  @Min(1)
  productId!: number;

  @IsNumber()
  qty!: number;
}

export class ReviewRequisitionDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReviewRequisitionItemDto)
  approvedItems!: ReviewRequisitionItemDto[];

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  sourceWarehouseId?: number;
}

export class GrantLateDiscountDto {
  @IsNumber()
  @Min(0.001)
  amount!: number;

  @IsString()
  @IsNotEmpty()
  supervisorPassword!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  clientTxId?: string;
}

export class ReverseFieldCollectionDto {
  @IsString()
  @IsNotEmpty()
  supervisorPassword!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}

export class ReclassifyFieldCollectionDto {
  @IsIn(['cash', 'instapay', 'vodafone_cash', 'bank_transfer'])
  newChannel!: 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer';

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  transferReference?: string;

  @IsOptional()
  @IsString()
  supervisorPassword?: string;
}

export class VehicleStockReturnItemDto {
  @IsInt()
  @Min(1)
  productId!: number;

  @IsNumber()
  @Min(0.001)
  qty!: number;
}

export class ReturnVehicleStockDto {
  @IsInt()
  @Min(1)
  warehouseId!: number;

  // returnAll: the server reads the vehicle's CURRENT stock inside
  // the return transaction; the screen sends no quantities, so a
  // sale/load while the screen was open cannot stale the return.
  @IsOptional()
  @IsBoolean()
  returnAll?: boolean;

  @ValidateIf((o) => o.returnAll !== true)
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => VehicleStockReturnItemDto)
  items?: VehicleStockReturnItemDto[];

  @IsString()
  @IsNotEmpty()
  supervisorPassword!: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  clientTxId?: string;
}

export class ResolveVehicleStockCountDto {
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CountedStockDto)
  countedStock!: CountedStockDto[];

  @IsIn(['keep', 'return_all', 'return_part'])
  returnMode!: 'keep' | 'return_all' | 'return_part';

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VehicleStockReturnItemDto)
  returnStock?: VehicleStockReturnItemDto[];
}

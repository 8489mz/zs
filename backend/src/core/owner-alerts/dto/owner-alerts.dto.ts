import { IsBoolean, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class UpdateOwnerAlertSettingsDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  alertOnSaleCancel?: boolean;

  @IsOptional()
  @IsBoolean()
  alertOnReturn?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(10_000_000)
  returnAlertThreshold?: number;

  @IsOptional()
  @IsBoolean()
  alertOnManualDiscount?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  manualDiscountAlertPct?: number;

  @IsOptional()
  @IsBoolean()
  alertOnBelowCost?: boolean;

  @IsOptional()
  @IsBoolean()
  alertOnNegativeStock?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(10_000_000)
  negativeStockAlertCost?: number;

  @IsOptional()
  @IsBoolean()
  alertOnShiftShortage?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(10_000_000)
  shiftShortageAlertThreshold?: number;

  @IsOptional()
  @IsBoolean()
  alertOnShiftCloseDigest?: boolean;

  @IsOptional()
  @IsBoolean()
  alertOnVelocity?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  velocityMaxCancelsPerShift?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  velocityMaxReturnsPerShift?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  velocityMaxDiscountsPerShift?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  velocityMaxPriceEditsPerShift?: number;
}

export class CreateOwnerAlertLinkTokenDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  label?: string;
}

export class ApplySilentMonitoringPresetDto {
  @IsOptional()
  @IsNumber()
  @Min(10)
  @Max(50)
  discountHardCapPct?: number;

  @IsOptional()
  @IsNumber()
  @Min(200)
  @Max(100_000)
  cashRefundHardCap?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(50)
  manualDiscountAlertPct?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(50_000)
  returnAlertThreshold?: number;

  @IsOptional()
  @IsBoolean()
  grantSafeCashierOperationalPerms?: boolean;
}

export class SendOwnerAlertTestDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

const HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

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

  @IsOptional()
  @IsBoolean()
  alertOnSaleEdit?: boolean;

  @IsOptional()
  @IsBoolean()
  shiftDigestVarianceOnly?: boolean;

  @IsOptional()
  @IsBoolean()
  dailyDigestEnabled?: boolean;

  @IsOptional()
  @IsString()
  @Matches(HHMM_REGEX)
  dailyDigestTime?: string;

  @IsOptional()
  @IsBoolean()
  morningBriefEnabled?: boolean;

  @IsOptional()
  @IsString()
  @Matches(HHMM_REGEX)
  morningBriefTime?: string;

  @IsOptional()
  @IsBoolean()
  weeklyPulseEnabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(6)
  weeklyPulseDay?: number;

  @IsOptional()
  @IsString()
  @Matches(HHMM_REGEX)
  weeklyPulseTime?: string;

  @IsOptional()
  @IsBoolean()
  lateShiftOpenEnabled?: boolean;

  @IsOptional()
  @IsString()
  @Matches(HHMM_REGEX)
  expectedOpenTime?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(240)
  lateOpenGraceMinutes?: number;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  workingDays?: number[];

  @IsOptional()
  @IsString()
  @Matches(HHMM_REGEX)
  workHoursEnd?: string;

  @IsOptional()
  @IsBoolean()
  zeroSaleGapEnabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(15)
  @Max(720)
  zeroSaleGapMinutes?: number;
}

export class UpdateOwnerAlertRecipientPrefsDto {
  @IsObject()
  notificationPrefs!: Record<string, boolean>;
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

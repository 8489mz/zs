import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

const parseBool = ({ value }: { value: unknown }) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.trim().toLowerCase() === 'true';
  return undefined;
};

export class SaasPreviewPackageDto {
  @IsOptional()
  @IsString()
  targetTenantId?: string;

  @IsOptional()
  @IsString()
  passphrase?: string;

  @IsOptional()
  @IsString()
  pick?: string;

  @IsOptional()
  @IsIn(['auto', 'preserve', 'remap'])
  strategy?: 'auto' | 'preserve' | 'remap';
}

export class SaasImportNewTenantPackageDto {
  @IsString()
  slug!: string;

  @IsOptional()
  @IsString()
  businessName?: string;

  @IsOptional()
  @IsString()
  ownerName?: string;

  @IsOptional()
  @IsString()
  ownerPhone?: string;

  @IsOptional()
  @IsString()
  ownerEmail?: string;

  @IsOptional()
  @IsString()
  planId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  saasPlanId?: number;

  @IsOptional()
  @IsIn(['trial', 'active'])
  status?: 'trial' | 'active';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  trialDays?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  durationMonths?: number;

  @IsOptional()
  @IsString()
  confirmation?: string;

  @IsOptional()
  @IsString()
  passphrase?: string;

  @IsOptional()
  @IsString()
  pick?: string;

  @IsOptional()
  @IsIn(['auto', 'preserve', 'remap'])
  strategy?: 'auto' | 'preserve' | 'remap';

  /**
   * INV-CORE4-TRANSFER-PLAN-GATE: manifest planId/extraFeatures are
   * ignored unless the platform super-admin explicitly opts in here.
   */
  @IsOptional()
  @Transform(parseBool)
  @IsBoolean()
  applyManifestPlan?: boolean;
}

export class SaasImportExistingTenantPackageDto {
  @IsOptional()
  @IsString()
  confirmation?: string;

  @IsOptional()
  @IsString()
  passphrase?: string;

  @IsOptional()
  @IsString()
  pick?: string;

  @IsOptional()
  @IsIn(['auto', 'preserve', 'remap'])
  strategy?: 'auto' | 'preserve' | 'remap';

  @IsOptional()
  @Transform(parseBool)
  @IsBoolean()
  applyManifestPlan?: boolean;
}

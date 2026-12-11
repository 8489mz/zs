import { IsIn, IsOptional, IsString } from 'class-validator';

export class ExportTenantPackageDto {
  @IsOptional()
  @IsString()
  passphrase?: string;
}

export class PreviewTenantPackageDto {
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

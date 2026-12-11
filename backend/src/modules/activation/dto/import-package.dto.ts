import { IsOptional, IsString } from 'class-validator';

export class ActivationPreviewPackageDto {
  @IsOptional()
  @IsString()
  passphrase?: string;

  @IsOptional()
  @IsString()
  pick?: string;
}

export class ActivationImportPackageDto {
  @IsOptional()
  @IsString()
  confirmation?: string;

  @IsOptional()
  @IsString()
  passphrase?: string;

  @IsOptional()
  @IsString()
  pick?: string;
}

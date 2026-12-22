import { IsArray, IsBoolean, IsIn, IsOptional, IsString, MinLength } from 'class-validator';
import { MIN_PASSWORD_LENGTH } from '../../../core/auth/utils/password-policy';

export class UpsertUserDto {
  @IsOptional()
  id?: string | number;

  // Closure 5-2: update preserves every unsent field, so identity
  // fields are optional at the DTO; create enforces them in service.
  @IsOptional()
  @IsString()
  @MinLength(1)
  username?: string;

  @IsOptional()
  @IsString()
  @MinLength(7)
  phone?: string;

  @IsOptional()
  @IsString()
  email?: string;

  @IsOptional()
  @IsString()
  countryCode?: string;

  @IsOptional()
  @IsString()
  @MinLength(MIN_PASSWORD_LENGTH)
  password?: string;

  @IsOptional()
  @IsString()
  @IsIn(['super_admin', 'admin', 'cashier'])
  role?: 'super_admin' | 'admin' | 'cashier';

  @IsOptional()
  @IsArray()
  permissions?: string[];

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsArray()
  branchIds?: string[];

  @IsOptional()
  @IsString()
  defaultBranchId?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsBoolean()
  mustChangePassword?: boolean;
}

import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class CreateDiscountApprovalOtpDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  repId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(60)
  ttlMinutes?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

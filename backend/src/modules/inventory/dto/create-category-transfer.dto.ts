import { IsInt, IsNotEmpty, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * P1-22: one DTO for both category bulk routes
 * (transfer-category and internal-transfer-category). The note field
 * is `note` -- the transfer-category service used to read `notes`,
 * so every note sent through this DTO was silently dropped, and a
 * caller sending `notes` was rejected by the whitelist pipe. Both
 * spellings are accepted now and normalized to one note in the
 * service; ids must be positive integers, never 0/negative/fractional
 * values that would resolve to a missing category or location.
 */
export class CreateCategoryTransferDto {
  @IsNotEmpty({ message: 'القسم مطلوب' })
  @Type(() => Number)
  @IsInt({ message: 'معرف القسم يجب أن يكون رقما صحيحا' })
  @Min(1, { message: 'معرف القسم يجب أن يكون رقما صحيحا' })
  categoryId!: number;

  @IsNotEmpty({ message: 'المخزن المحول منه مطلوب' })
  @Type(() => Number)
  @IsInt({ message: 'معرف المخزن يجب أن يكون رقما صحيحا' })
  @Min(1, { message: 'معرف المخزن يجب أن يكون رقما صحيحا' })
  fromLocationId!: number;

  @IsNotEmpty({ message: 'المخزن المحول إليه مطلوب' })
  @Type(() => Number)
  @IsInt({ message: 'معرف المخزن يجب أن يكون رقما صحيحا' })
  @Min(1, { message: 'معرف المخزن يجب أن يكون رقما صحيحا' })
  toLocationId!: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;

  /** Legacy alias of `note`, accepted and normalized in the service. */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

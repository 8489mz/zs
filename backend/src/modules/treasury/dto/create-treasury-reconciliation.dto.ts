import { IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, MaxLength, Min, MinLength } from 'class-validator';

export class CreateTreasuryReconciliationDto {
  @IsInt()
  @Min(1)
  accountId!: number;

  @IsNumber()
  countedBalance!: number;

  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  ownerDrawingPortion?: number;

  @IsOptional()
  @IsIn(['cash_variance', 'bank_fee', 'owner_drawing', 'adjustment_loss', 'other_income'])
  varianceClassification?: 'cash_variance' | 'bank_fee' | 'owner_drawing' | 'adjustment_loss' | 'other_income';

  @IsString()
  @MinLength(8)
  @MaxLength(160)
  requestKey!: string;
}

import { IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, MaxLength, Min, MinLength } from 'class-validator';

export class CreateOwnerDrawingDto {
  @IsIn(['withdrawal', 'injection'])
  direction!: 'withdrawal' | 'injection';

  @IsNumber()
  @Min(0.001)
  amount!: number;

  @IsString()
  @IsNotEmpty()
  date!: string;

  @IsIn(['main_treasury', 'bank', 'cash_drawer'])
  cashSource!: 'main_treasury' | 'bank' | 'cash_drawer';

  @IsOptional()
  @IsInt()
  @Min(1)
  sourceAccountId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsString()
  @MinLength(8)
  @MaxLength(160)
  requestKey!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  branchId?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  locationId?: number;
}

import { Type } from 'class-transformer';
import { IsNotEmpty, IsOptional, IsString, ValidateNested } from 'class-validator';
import { UpsertPurchaseDto } from './upsert-purchase.dto';

/*
 * INV-PURCHASE-CANCEL-AMEND: POST /api/purchases/:id/amend body.
 * `reason` is required (it lands on the cancelled original and the
 * audit row); `managerPin` follows the same manager door as cancel;
 * `replacement` is a full create payload, validated nested exactly
 * like POST /api/purchases.
 */
export class AmendPurchaseDto {
  @IsString()
  @IsNotEmpty()
  reason!: string;

  @IsOptional()
  @IsString()
  managerPin?: string;

  @ValidateNested()
  @Type(() => UpsertPurchaseDto)
  replacement!: UpsertPurchaseDto;
}

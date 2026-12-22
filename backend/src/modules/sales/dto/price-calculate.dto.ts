/*
 * D5 sales — price-list calculate DTO.
 *
 * CalculatePriceDto: the caller (price-lists.api.ts calculate)
 * sends { customerId?, productId, quantity, basePrice,
 * paymentTerms? }. The controller defaults quantity to 1 and
 * basePrice to 0, so both stay optional; paymentTerms is the
 * credit-branch switch of the pricing engine
 * (INV-VAN-PRICE-LIST-WIRING) and only 'cash' | 'credit' are
 * meaningful.
 */

import { IsIn, IsNumber, IsOptional, Max, Min } from 'class-validator';

export class CalculatePriceDto {
  @IsOptional()
  @IsNumber()
  customerId?: number | null;

  @IsNumber()
  @Min(1)
  productId!: number;

  @IsOptional()
  @IsNumber()
  @Min(0.001)
  @Max(1000000)
  quantity?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100000000)
  basePrice?: number;

  @IsOptional()
  @IsIn(['cash', 'credit'])
  paymentTerms?: 'cash' | 'credit';
}

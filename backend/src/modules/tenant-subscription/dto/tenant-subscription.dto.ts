import { IsIn, IsNumber, IsOptional, IsString } from 'class-validator';
import { CATALOG_BILLING_PERIOD_MONTHS } from '../pricing/pricing-catalog.service';

export class RequestRenewalDto {
  @IsNumber()
  planId!: number;

  // Catalog-only durations (Prompt 2, SA1): monthly or annual.
  @IsOptional()
  @IsIn([...CATALOG_BILLING_PERIOD_MONTHS])
  billingPeriodMonths?: number;

  @IsOptional()
  @IsString()
  paymentMethod?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class InitiateOnlinePaymentDto {
  @IsNumber()
  planId!: number;

  // Catalog-only durations (Prompt 2, SA1): monthly or annual.
  @IsOptional()
  @IsIn([...CATALOG_BILLING_PERIOD_MONTHS])
  billingPeriodMonths?: number;

  @IsOptional()
  @IsString()
  gateway?: 'xpay' | 'paymob' | 'stripe';

  @IsOptional()
  @IsString()
  redirectUrl?: string;
}

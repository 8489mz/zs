/*
 * D10 — saas-admin lifecycle write DTOs (new file; 4 sites).
 *
 * Caller traps (verified against saas-admin.api.ts at 7413c4f3e):
 * - DeleteTenantDto / WipeTenantDataDto: superAdminPassword is REQUIRED
 *   and NON-EMPTY (the service verifies it in production; the frontend
 *   always sends it).
 * - ExitImpersonationDto: intentionally EMPTY. The platform session to
 *   return to travels only in the HttpOnly return cookie; a body carrying
 *   an originalSessionId is rejected by the whitelist pipe.
 * - SeedTenantDemoDto: ALL fields optional (activityType defaults to
 *   'supermarket'; no whitelist found).
 */
import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class DeleteTenantDto {
  @IsString()
  @IsNotEmpty()
  superAdminPassword!: string;

  @IsOptional()
  @IsString()
  slugConfirmation?: string;
}

export class ArchiveTenantDto extends DeleteTenantDto {}

export class PurgeTenantDto extends DeleteTenantDto {
  @IsString()
  @IsNotEmpty()
  permanentConfirmation!: string;
}

export class ExitImpersonationDto {
  // No fields by design: exit reads the HttpOnly return cookie only.
}

export class SeedTenantDemoDto {
  @IsOptional()
  @IsString()
  activityType?: string;

  @IsOptional()
  @IsBoolean()
  wipeExisting?: boolean;

  @IsOptional()
  @IsBoolean()
  seedSales?: boolean;

  @IsOptional()
  @IsBoolean()
  seedOnlineOrders?: boolean;
}

export class WipeTenantDataDto {
  @IsString()
  @IsNotEmpty()
  superAdminPassword!: string;

  @IsOptional()
  @IsString()
  slugConfirmation?: string;
}

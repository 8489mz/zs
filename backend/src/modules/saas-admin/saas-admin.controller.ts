import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  boundedFileInterceptor,
  PACKAGE_UPLOAD_EXTENSIONS,
  PACKAGE_UPLOAD_MAX_BYTES,
  withUploadedFileBuffer,
} from '../../core/uploads/bounded-upload';
import type { Response } from 'express';
import { SessionAuthGuard } from '../../core/auth/guards/session-auth.guard';
import { SuperAdminRoleGuard } from '../../core/auth/guards/super-admin-role.guard';
import { RequestWithAuth } from '../../core/auth/interfaces/request-with-auth.interface';
import {
  ActivateTenantDto,
  CreateTrialTenantDto,
  ExtendTrialDto,
  ListSaasTenantsQueryDto,
  ResetOwnerPasswordDto,
  TenantStatusActionDto,
  RenewTenantDto,
  CreateSaasPlanDto,
  UpdateSaasPlanDto,
  RecordPaymentDto,
  UpdateTenantPlanDto,
  UpdateTenantSlugDto,
} from './dto/saas-admin.dto';
import { SaasAdminService } from './saas-admin.service';
import { resolveClientIp } from '../../common/middleware/storefront-public-rate-limit.middleware';
import { IMPERSONATION_RETURN_COOKIE } from '../../core/auth/utils/auth-cookie-cleanup';
import {
  ArchiveTenantDto,
  PurgeTenantDto,
  DeleteTenantDto,
  ExitImpersonationDto,
  SeedTenantDemoDto,
  WipeTenantDataDto,
} from './dto/saas-admin-lifecycle-write.dto';
import {
  SaasImportExistingTenantPackageDto,
  SaasImportNewTenantPackageDto,
  SaasPreviewPackageDto,
} from './dto/saas-admin-transfer.dto';
import { UpdateSeasonalThemeDto } from './dto/seasonal-theme.dto';
import { SeasonalThemeConfigService } from '../../common/seasonal-theme/seasonal-theme-config.service';

@Controller(['api/saas-admin', 'api/v1/saas-admin'])
@UseGuards(SessionAuthGuard, SuperAdminRoleGuard)
export class SaasAdminController {
  constructor(
    private readonly service: SaasAdminService,
    private readonly seasonalThemes: SeasonalThemeConfigService,
  ) {}

  @Get('seasonal-theme')
  getSeasonalTheme(@Req() req: RequestWithAuth) {
    return this.seasonalThemes.getAdminConfig(req.authContext!);
  }

  @Put('seasonal-theme')
  updateSeasonalTheme(@Body() body: UpdateSeasonalThemeDto, @Req() req: RequestWithAuth) {
    return this.seasonalThemes.updateAdminConfig(body, req.authContext!);
  }

  @Get('plans')
  listPlans(@Req() req: RequestWithAuth) {
    return this.service.listPlans(req.authContext!);
  }

  @Get('feature-plans')
  listFeaturePlans(@Req() req: RequestWithAuth) {
    return this.service.listFeaturePlans(req.authContext!);
  }

  @Post('plans')
  createPlan(@Body() body: CreateSaasPlanDto, @Req() req: RequestWithAuth) {
    return this.service.createPlan(body, req.authContext!);
  }

  @Post('plans/:id')
  updatePlan(@Param('id') id: string, @Body() body: UpdateSaasPlanDto, @Req() req: RequestWithAuth) {
    return this.service.updatePlan(Number(id), body, req.authContext!);
  }

  @Get('tenants/:id/subscriptions')
  getSubscriptions(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.service.getSubscriptions(id, req.authContext!);
  }

  @Post('tenants/:id/renew')
  renewTenant(@Param('id') id: string, @Body() body: RenewTenantDto, @Req() req: RequestWithAuth) {
    return this.service.renewTenant(id, body, req.authContext!);
  }

  @Post('tenants/:id/payment')
  recordPayment(@Param('id') id: string, @Body() body: RecordPaymentDto, @Req() req: RequestWithAuth) {
    return this.service.recordPayment(id, body, req.authContext!);
  }

  @Get('tenants')
  listTenants(@Query() query: ListSaasTenantsQueryDto, @Req() req: RequestWithAuth) {
    return this.service.listTenants(query, req.authContext!);
  }

  @Get('tenants/:id')
  getTenantById(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.service.getTenantById(id, req.authContext!);
  }

  @Get('tenants/:id/timeline')
  getTenantTimeline(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.service.getTenantTimeline(id, req.authContext!);
  }

  @Post('tenants/trial')
  createTrialTenant(@Body() body: CreateTrialTenantDto, @Req() req: RequestWithAuth) {
    return this.service.createTrialTenant(body, req.authContext!);
  }

  @Post('tenants/preview-package')
  @UseInterceptors(
    boundedFileInterceptor('file', { maxBytes: PACKAGE_UPLOAD_MAX_BYTES, extensions: PACKAGE_UPLOAD_EXTENSIONS }),
  )
  previewTenantPackage(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: SaasPreviewPackageDto,
    @Req() req: RequestWithAuth,
  ) {
    if (!file?.size) throw new BadRequestException('No file uploaded');
    return withUploadedFileBuffer(file, (buffer) => this.service.previewTenantPackage(buffer, body, req.authContext!));
  }

  @Post('tenants/import-package')
  @UseInterceptors(
    boundedFileInterceptor('file', { maxBytes: PACKAGE_UPLOAD_MAX_BYTES, extensions: PACKAGE_UPLOAD_EXTENSIONS }),
  )
  importNewTenantPackage(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: SaasImportNewTenantPackageDto,
    @Req() req: RequestWithAuth,
  ) {
    if (!file?.size) throw new BadRequestException('No file uploaded');
    return withUploadedFileBuffer(file, (buffer) =>
      this.service.importNewTenantPackage(buffer, body, req.authContext!),
    );
  }

  @Post('tenants/:id/import-package')
  @UseInterceptors(
    boundedFileInterceptor('file', { maxBytes: PACKAGE_UPLOAD_MAX_BYTES, extensions: PACKAGE_UPLOAD_EXTENSIONS }),
  )
  importIntoExistingTenantPackage(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: SaasImportExistingTenantPackageDto,
    @Req() req: RequestWithAuth,
  ) {
    if (!file?.size) throw new BadRequestException('No file uploaded');
    return withUploadedFileBuffer(file, (buffer) =>
      this.service.importIntoExistingTenantPackage(id, buffer, body, req.authContext!),
    );
  }

  @Post('tenants/:id/activate')
  activateTenant(@Param('id') id: string, @Body() body: ActivateTenantDto, @Req() req: RequestWithAuth) {
    return this.service.activateTenant(id, body, req.authContext!);
  }

  @Post('tenants/:id/suspend')
  suspendTenant(@Param('id') id: string, @Body() body: TenantStatusActionDto, @Req() req: RequestWithAuth) {
    return this.service.suspendTenant(id, body, req.authContext!);
  }

  @Post('tenants/:id/expire')
  expireTenant(@Param('id') id: string, @Body() body: TenantStatusActionDto, @Req() req: RequestWithAuth) {
    return this.service.expireTenant(id, body, req.authContext!);
  }

  @Post('tenants/:id/extend-trial')
  extendTrial(@Param('id') id: string, @Body() body: ExtendTrialDto, @Req() req: RequestWithAuth) {
    return this.service.extendTrial(id, body, req.authContext!);
  }

  @Post('tenants/:id/unlock-owner')
  unlockOwner(@Param('id') id: string, @Req() req: RequestWithAuth) {
    return this.service.unlockOwner(id, req.authContext!);
  }

  @Post('tenants/:id/reset-owner-password')
  resetOwnerPassword(@Param('id') id: string, @Body() body: ResetOwnerPasswordDto, @Req() req: RequestWithAuth) {
    return this.service.resetOwnerPassword(id, body, req.authContext!);
  }

  @Post('tenants/:id/archive')
  archiveTenant(@Param('id') id: string, @Body() body: ArchiveTenantDto, @Req() req: RequestWithAuth) {
    return this.service.archiveTenant(id, body, req.authContext!);
  }

  // Permanent purge: archived tenants only, slug + «حذف نهائي» + password.
  @Post('tenants/:id/purge')
  purgeTenant(@Param('id') id: string, @Body() body: PurgeTenantDto, @Req() req: RequestWithAuth) {
    return this.service.purgeTenant(id, body, req.authContext!);
  }

  // Legacy route kept for old clients: it archives, never purges.
  @Post('tenants/:id/delete')
  deleteTenant(@Param('id') id: string, @Body() body: DeleteTenantDto, @Req() req: RequestWithAuth) {
    return this.service.archiveTenant(id, body, req.authContext!);
  }

  @Get('tenants/:id/export-package')
  async exportTenantPackage(
    @Param('id') id: string,
    @Req() req: RequestWithAuth,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { buffer, fileName } = await this.service.exportTenantPackage(id, req.authContext!);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Length', String(buffer.length));
    return buffer;
  }

  @Post('tenants/:id/plan')
  updateTenantPlan(@Param('id') id: string, @Body() body: UpdateTenantPlanDto, @Req() req: RequestWithAuth) {
    return this.service.updateTenantPlan(id, body, req.authContext!);
  }

  @Post('tenants/:id/slug')
  updateTenantSlug(@Param('id') id: string, @Body() body: UpdateTenantSlugDto, @Req() req: RequestWithAuth) {
    return this.service.updateTenantSlug(id, body.slug, req.authContext!);
  }

  @Post('tenants/:id/impersonate')
  async impersonateTenant(
    @Param('id') id: string,
    @Req() req: RequestWithAuth,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.service.impersonateTenant(id, req.authContext!, {
      ipAddress: resolveClientIp(req.ip || req.socket?.remoteAddress, req.headers['x-real-ip']),
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '',
    });
    // Both session ids travel ONLY as HttpOnly cookies: the impersonation
    // session replaces the auth cookie, the platform session to return to
    // rides the path-scoped return cookie. Neither id appears in JSON, so
    // page JS (or an XSS) can never read or store the super-admin session.
    this.service.setImpersonationCookies(
      res,
      result.sessionId,
      result.expiresAt,
      result.originalSessionId,
      result.originalExpiresAt,
    );
    return {
      ok: true,
      loginPayload: await this.service.buildLoginPayload(result.auth),
    };
  }

  @Post('exit-impersonation')
  async exitImpersonation(
    @Body() _body: ExitImpersonationDto,
    @Req() req: RequestWithAuth,
    @Res({ passthrough: true }) res: Response,
  ) {
    const cookieHeader = typeof req.headers.cookie === 'string' ? req.headers.cookie : '';
    const rawReturn = cookieHeader
      .split(';')
      .map((entry) => entry.trim())
      .find((entry) => entry.startsWith(`${IMPERSONATION_RETURN_COOKIE}=`))
      ?.slice(IMPERSONATION_RETURN_COOKIE.length + 1)
      .trim();
    let originalSessionId = '';
    try {
      originalSessionId = rawReturn ? decodeURIComponent(rawReturn) : '';
    } catch {
      originalSessionId = '';
    }
    const result = await this.service.exitImpersonation(originalSessionId, req.authContext!, {
      ipAddress: resolveClientIp(req.ip || req.socket?.remoteAddress, req.headers['x-real-ip']),
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '',
    });
    this.service.setAuthCookies(res, result.sessionId, result.expiresAt);
    this.service.clearImpersonationReturnCookie(res);
    return {
      ok: true,
      loginPayload: await this.service.buildLoginPayload(result.auth),
    };
  }

  @Post('tenants/:id/seed-demo')
  seedTenantDemo(@Param('id') id: string, @Body() body: SeedTenantDemoDto, @Req() req: RequestWithAuth) {
    return this.service.seedTenantDemo(id, body, req.authContext!);
  }

  @Post('tenants/:id/wipe-data')
  wipeTenantData(@Param('id') id: string, @Body() body: WipeTenantDataDto, @Req() req: RequestWithAuth) {
    return this.service.wipeTenantData(id, body?.superAdminPassword || '', req.authContext!, body?.slugConfirmation);
  }
}

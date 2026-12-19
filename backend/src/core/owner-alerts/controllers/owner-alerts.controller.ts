import { Body, Controller, Delete, Get, Param, ParseIntPipe, Post, Put, Req, UseGuards } from '@nestjs/common';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import type { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { CloudSaasOnlyGuard, OwnerAlertsAdminOnlyGuard } from '../guards/cloud-saas-only.guard';
import {
  ApplySilentMonitoringPresetDto,
  CreateOwnerAlertLinkTokenDto,
  SendOwnerAlertTestDto,
  UpdateOwnerAlertRecipientPrefsDto,
  UpdateOwnerAlertRecipientRoleDto,
  UpdateOwnerAlertSettingsDto,
} from '../dto/owner-alerts.dto';
import { OwnerAlertManagementService } from '../services/owner-alert-management.service';
import { OwnerAlertPresetService } from '../services/owner-alert-preset.service';
import { RequireFeature } from '../../auth/decorators/feature.decorator';
import { FeatureGuard } from '../../auth/guards/feature.guard';

@Controller(['api/owner-alerts', 'api/v1/owner-alerts'])
@UseGuards(CloudSaasOnlyGuard, SessionAuthGuard, OwnerAlertsAdminOnlyGuard, FeatureGuard)
@RequireFeature('ownerAlerts')
export class OwnerAlertsController {
  constructor(
    private readonly management: OwnerAlertManagementService,
    private readonly preset: OwnerAlertPresetService,
  ) {}

  @Get()
  getOverview(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.management.getOverview(req.authContext!);
  }

  @Put('settings')
  updateSettings(
    @Body() payload: UpdateOwnerAlertSettingsDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.management.updateSettings(payload, req.authContext!);
  }

  @Post('link-token')
  createLinkToken(
    @Body() payload: CreateOwnerAlertLinkTokenDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.management.createLinkToken(payload, req.authContext!);
  }

  @Put('recipients/:id/prefs')
  updateRecipientPrefs(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: UpdateOwnerAlertRecipientPrefsDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.management.updateRecipientPrefs(id, payload, req.authContext!);
  }

  @Put('recipients/:id/role')
  updateRecipientRole(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: UpdateOwnerAlertRecipientRoleDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.management.updateRecipientRole(id, payload, req.authContext!);
  }

  @Delete('recipients/:id')
  revokeRecipient(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.management.revokeRecipient(id, req.authContext!);
  }

  @Post('test')
  sendTestAlert(@Body() payload: SendOwnerAlertTestDto, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.management.sendTestAlert(payload, req.authContext!);
  }

  @Get('preset/silent-monitoring')
  previewSilentMonitoringPreset(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.preset.previewSilentMonitoringPreset(req.authContext!);
  }

  @Post('preset/silent-monitoring/apply')
  applySilentMonitoringPreset(
    @Body() payload: ApplySilentMonitoringPresetDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.preset.applySilentMonitoringPreset(payload, req.authContext!);
  }

  @Post('preset/silent-monitoring/revert')
  revertSilentMonitoringPreset(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.preset.revertSilentMonitoringPreset(req.authContext!);
  }
}

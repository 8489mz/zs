import { Controller, Get, Post, Body, Header, Param, Query, ParseIntPipe, Req, UseGuards } from '@nestjs/common';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../../core/auth/guards/permissions.guard';
import { RequirePermissions } from '../../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { WhatsAppGatewayService, WhatsAppConfig } from '../services/whatsapp-gateway.service';
import { WhatsAppConfigDto } from '../dto/settings-write.dto';
import { WhatsAppWebhookDto } from '../dto/whatsapp-webhook.dto';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';

@Controller(['api/settings/whatsapp', 'api/v1/settings/whatsapp'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireFeature('whatsapp')
export class WhatsAppGatewayController {
  constructor(private readonly whatsappService: WhatsAppGatewayService) {}

  @Get()
  @RequirePermissions('canManageSettings')
  getConfig(@Req() req: RequestWithAuth): Promise<WhatsAppConfig> {
    return this.whatsappService.getConfig(req.authContext!);
  }

  @Post()
  @RequirePermissions('canManageSettings')
  saveConfig(@Body() payload: WhatsAppConfigDto, @Req() req: RequestWithAuth): Promise<{ ok: boolean }> {
    return this.whatsappService.saveConfig(payload, req.authContext!);
  }

  @Post('test')
  @RequirePermissions('canManageSettings')
  sendTestMessage(
    @Body('phone') phone: string,
    @Req() req: RequestWithAuth,
  ): Promise<{ success: boolean; message?: string }> {
    return this.whatsappService.sendTestMessage(phone, req.authContext!);
  }

  @Post('simulate-bot')
  @RequirePermissions('canManageSettings')
  simulateBot(@Body('question') question: string, @Req() req: RequestWithAuth) {
    const { tenantId } = requireTenantScope(req.authContext!);
    return this.whatsappService.handleInboundWebhook({ phone: '01000000000', question, simulate: true }, tenantId);
  }

  @Post('send-invoice/:saleId')
  @RequirePermissions('sales')
  sendInvoice(
    @Param('saleId', ParseIntPipe) saleId: number,
    @Req() req: RequestWithAuth,
  ): Promise<{ success: boolean; message?: string }> {
    return this.whatsappService.sendInvoiceNotification(saleId, req.authContext!);
  }
}

@Controller(['api/whatsapp', 'api/v1/whatsapp'])
export class WhatsAppPublicWebhookController {
  constructor(private readonly whatsappService: WhatsAppGatewayService) {}

  @Get('webhook')
  @Header('Content-Type', 'text/plain')
  verifyWebhook(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') verifyToken: string,
    @Query('hub.challenge') challenge: string,
    @Query('tenantId') tenantId?: string,
  ): Promise<string> {
    return this.whatsappService.verifyWebhookChallenge(tenantId, mode, verifyToken, challenge);
  }

  @Get('webhook/:tenantId')
  @Header('Content-Type', 'text/plain')
  verifyTenantWebhook(
    @Param('tenantId') tenantId: string,
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') verifyToken: string,
    @Query('hub.challenge') challenge: string,
  ): Promise<string> {
    return this.whatsappService.verifyWebhookChallenge(tenantId, mode, verifyToken, challenge);
  }

  @Post('webhook')
  handleWebhook(@Body() body: WhatsAppWebhookDto, @Req() req: any, @Query('tenantId') tenantId?: string) {
    return this.whatsappService.handleVerifiedInboundWebhook(
      body,
      tenantId,
      req.headers['x-zs-webhook-signature'],
      req.rawBody,
    );
  }

  @Post('webhook/:tenantId')
  handleTenantWebhook(@Param('tenantId') tenantId: string, @Body() body: WhatsAppWebhookDto, @Req() req: any) {
    return this.whatsappService.handleVerifiedInboundWebhook(
      body,
      tenantId,
      req.headers['x-zs-webhook-signature'],
      req.rawBody,
    );
  }
}

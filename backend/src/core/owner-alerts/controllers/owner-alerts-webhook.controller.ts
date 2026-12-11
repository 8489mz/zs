import { Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { CloudSaasOnlyGuard } from '../guards/cloud-saas-only.guard';
import { OwnerAlertWebhookService } from '../services/owner-alert-webhook.service';

/**
 * Public Telegram Bot webhook endpoint.
 * Reads raw `req.body` directly to avoid `requestValidationPipe`'s `forbidNonWhitelisted`
 * rejecting future Telegram Update fields, validates `x-telegram-bot-api-secret-token`
 * with `crypto.timingSafeEqual`, and parses with Zod `.passthrough()`.
 */
@Controller(['api/telegram/owner-alerts', 'api/v1/telegram/owner-alerts'])
@UseGuards(CloudSaasOnlyGuard)
export class OwnerAlertsWebhookController {
  constructor(private readonly webhookService: OwnerAlertWebhookService) {}

  @Post('webhook')
  @HttpCode(200)
  handleWebhook(@Req() req: Request): Promise<{ ok: true; action: string }> {
    return this.webhookService.handleTelegramUpdate(req.headers['x-telegram-bot-api-secret-token'], req.body);
  }
}

import * as crypto from 'node:crypto';
import { Inject, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { z } from 'zod';
import { KYSELY_DB } from '../../../database/database.constants';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { escapeHtml } from '../../../common/utils/escape-html';
import { hashOwnerLinkToken } from './owner-alert-management.service';
import { OwnerAlertSettingsCacheService } from './owner-alert-settings-cache.service';
import { OwnerAlertTelegramClientService } from './owner-alert-telegram-client.service';

const telegramUpdateSchema = z
  .object({
    update_id: z.number().optional(),
    message: z
      .object({
        text: z.string().optional(),
        chat: z
          .object({
            id: z.union([z.number(), z.string()]),
            username: z.string().optional(),
            first_name: z.string().optional(),
          })
          .passthrough()
          .optional(),
        from: z
          .object({
            username: z.string().optional(),
            first_name: z.string().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export function verifyTelegramWebhookSecret(providedHeader: unknown, expectedSecret: string): boolean {
  const expected = String(expectedSecret || '').trim();
  const provided = Array.isArray(providedHeader) ? String(providedHeader[0] || '') : String(providedHeader || '');
  if (!expected || !provided) return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

@Injectable()
export class OwnerAlertWebhookService {
  private readonly logger = new Logger(OwnerAlertWebhookService.name);

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly telegramClient: OwnerAlertTelegramClientService,
    private readonly settingsCache: OwnerAlertSettingsCacheService,
  ) {}

  async handleTelegramUpdate(secretHeader: unknown, rawBody: unknown): Promise<{ ok: true; action: string }> {
    const expectedSecret = this.telegramClient.getWebhookSecret();
    if (!verifyTelegramWebhookSecret(secretHeader, expectedSecret)) {
      throw new UnauthorizedException({ code: 'INVALID_TELEGRAM_WEBHOOK_SECRET', message: 'Invalid webhook secret' });
    }

    const parsed = telegramUpdateSchema.safeParse(rawBody);
    if (!parsed.success) {
      return { ok: true, action: 'ignored_malformed' };
    }

    const msg = parsed.data.message;
    const text = String(msg?.text || '').trim();
    const chatId = msg?.chat?.id != null ? String(msg.chat.id).trim() : '';
    if (!chatId || !text) {
      return { ok: true, action: 'ignored_non_text' };
    }

    const match = text.match(/^\/start(?:@\S+)?\s+link_([A-Za-z0-9_-]{12,128})$/i);
    if (!match) {
      if (/^\/start(?:@\S+)?(?:\s|$)/i.test(text)) {
        await this.telegramClient
          .sendHtmlMessage(
            chatId,
            '<b>مرحباً بك في رادار المالك — Z-Systems</b>\nلربط حسابك واستقبال تنبيهات كشف التلاعب وملخص الورديات، افتح نظام Z-Systems السحابي وامسح رمز الـ QR من داخل <b>الإعدادات ← رادار المالك (تليجرام)</b>.',
          )
          .catch(() => undefined);
        return { ok: true, action: 'welcome_sent' };
      }
      return { ok: true, action: 'ignored_command' };
    }

    const rawToken = match[1];
    const tokenHash = hashOwnerLinkToken(rawToken);
    const username = msg?.from?.username || msg?.chat?.username || null;
    const firstName = msg?.from?.first_name || msg?.chat?.first_name || null;

    try {
      const outcome = await this.db.transaction().execute(async (trx) => {
        const pending = await trx
          .selectFrom('owner_alert_recipients')
          .select(['id', 'tenant_id', 'account_id', 'label', 'link_expires_at'])
          .where('link_token_hash', '=', tokenHash)
          .where('status', '=', 'pending_link')
          .forUpdate()
          .executeTakeFirst();

        if (!pending || !pending.link_expires_at || new Date(pending.link_expires_at).getTime() <= Date.now()) {
          return { status: 'expired_or_invalid' as const };
        }

        const duplicateActive = await trx
          .selectFrom('owner_alert_recipients')
          .select(['id', 'label'])
          .where('tenant_id', '=', pending.tenant_id)
          .where('telegram_chat_id', '=', chatId)
          .where('status', '=', 'active')
          .executeTakeFirst();

        if (duplicateActive) {
          await trx
            .updateTable('owner_alert_recipients')
            .set({ status: 'revoked', link_token_hash: null, updated_at: new Date() })
            .where('id', '=', Number(pending.id))
            .execute();
          return { status: 'already_linked' as const, tenantId: pending.tenant_id };
        }

        await trx
          .updateTable('owner_alert_recipients')
          .set({
            status: 'active',
            telegram_chat_id: chatId,
            telegram_username: username,
            telegram_first_name: firstName,
            link_token_hash: null,
            linked_at: new Date(),
            last_error: null,
            updated_at: new Date(),
          })
          .where('id', '=', Number(pending.id))
          .where('status', '=', 'pending_link')
          .execute();

        // Auto-initialize and enable owner_alert_settings on first link (does not overwrite existing settings)
        await sql`
          INSERT INTO owner_alert_settings (tenant_id, account_id, enabled)
          VALUES (${pending.tenant_id}, ${pending.account_id}, TRUE)
          ON CONFLICT (tenant_id) DO NOTHING
        `.execute(trx);

        const tenant = await trx
          .selectFrom('tenants')
          .select(['business_name', 'slug'])
          .where('id', '=', pending.tenant_id)
          .executeTakeFirst()
          .catch(() => undefined);

        return {
          status: 'linked' as const,
          tenantId: pending.tenant_id,
          label: pending.label,
          businessName: String(tenant?.business_name || tenant?.slug || pending.tenant_id),
        };
      });

      if (outcome.status === 'linked') {
        this.settingsCache.invalidate(outcome.tenantId);
        void this.telegramClient
          .sendHtmlMessage(
            chatId,
            `<b>تم ربط حسابك بنجاح برادار المالك — Z-Systems</b>\n<b>المنشأة:</b> ${escapeHtml(outcome.businessName)}\n<b>التسمية:</b> ${escapeHtml(outcome.label)}\n\nستصلك الآن تنبيهات كشف التلاعب اللحظية وملخص إقفال الورديات تلقائياً وبشكل صامت تماماً.`,
          )
          .catch(() => undefined);
        return { ok: true, action: 'linked' };
      }

      if (outcome.status === 'already_linked') {
        void this.telegramClient
          .sendHtmlMessage(chatId, 'حساب تليجرام هذا مربوط بالفعل بهذه المنشأة ونشط لاستقبال التنبيهات.')
          .catch(() => undefined);
        return { ok: true, action: 'already_linked' };
      }

      void this.telegramClient
        .sendHtmlMessage(
          chatId,
          'انتهت صلاحية رابط الربط أو تم استخدامه مسبقاً. يرجى إنشاء رمز QR جديد من صفحة إعدادات رادار المالك.',
        )
        .catch(() => undefined);
      return { ok: true, action: 'expired_or_invalid' };
    } catch (err) {
      this.logger.warn(`Owner alerts webhook link error: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: true, action: 'handled_error' };
    }
  }
}

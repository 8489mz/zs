import * as crypto from 'node:crypto';
import { Inject, Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';
import { z } from 'zod';
import { KYSELY_DB } from '../../../database/database.constants';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { runWithoutTenantScope } from '../../tenant/tenant-scope.storage';
import { escapeHtml } from '../../../common/utils/escape-html';
import {
  applyPrefToggle,
  isQueryAllowedForRole,
  normalizePrefs,
  normalizeRecipientRole,
  prefMetaFor,
  type OwnerAlertRecipientRole,
} from '../engines/owner-alert-prefs.engine';
import type { FormatAlertContext } from '../engines/owner-alert-formatter.engine';
import {
  formatCashShiftQuery,
  formatCreditSuppliersQuery,
  formatRadarTodayQuery,
  formatSalesTodayQuery,
} from '../engines/owner-alert-query-formatter.engine';
import { formatSmartStockMessages } from '../engines/owner-alert-stock-formatter.engine';
import {
  TG_BTN_MY_PREFS,
  TG_BTN_SWITCH_BRANCH,
  buildBranchSwitcherMarkup,
  buildBranchSwitcherText,
  buildMainReplyKeyboard,
  buildPrefsInlineMarkup,
  buildPrefsMenuText,
  buildQueryRefreshMarkup,
  parseTelegramCallbackData,
  resolveQueryTypeFromButton,
} from '../engines/owner-alert-telegram-ui.engine';
import { hashOwnerLinkToken } from './owner-alert-management.service';
import { OwnerAlertSettingsCacheService } from './owner-alert-settings-cache.service';
import { OwnerAlertTelegramClientService } from './owner-alert-telegram-client.service';
import {
  OwnerAlertQueryCacheService,
  type ChatRecipientContext,
  type OwnerAlertQueryType,
} from './owner-alert-query-cache.service';
import { OwnerAlertQueriesService } from './owner-alert-queries.service';
import { OwnerAlertStockQueriesService } from './owner-alert-stock-queries.service';
import { checkTenantOperational } from '../../auth/utils/portal-tenant-status';

const chatSchema = z
  .object({
    id: z.union([z.number(), z.string()]),
    username: z.string().optional(),
    first_name: z.string().optional(),
  })
  .passthrough();

const fromSchema = z
  .object({
    id: z.union([z.number(), z.string()]).optional(),
    username: z.string().optional(),
    first_name: z.string().optional(),
  })
  .passthrough();

const telegramUpdateSchema = z
  .object({
    update_id: z.number().optional(),
    message: z
      .object({
        message_id: z.number().optional(),
        text: z.string().optional(),
        chat: chatSchema.optional(),
        from: fromSchema.optional(),
      })
      .passthrough()
      .optional(),
    callback_query: z
      .object({
        id: z.string(),
        data: z.string().optional(),
        from: fromSchema.optional(),
        message: z
          .object({
            message_id: z.number().optional(),
            chat: chatSchema.optional(),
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
  private readonly seenUpdateIds = new Map<number, true>();
  private readonly queryCache: OwnerAlertQueryCacheService;
  private readonly queries: OwnerAlertQueriesService;
  private readonly stockQueries: OwnerAlertStockQueriesService;

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly telegramClient: OwnerAlertTelegramClientService,
    private readonly settingsCache: OwnerAlertSettingsCacheService,
    @Optional() queryCache?: OwnerAlertQueryCacheService,
    @Optional() queries?: OwnerAlertQueriesService,
    @Optional() stockQueries?: OwnerAlertStockQueriesService,
  ) {
    this.queryCache = queryCache ?? new OwnerAlertQueryCacheService(settingsCache);
    this.queries = queries ?? new OwnerAlertQueriesService(db);
    this.stockQueries = stockQueries ?? new OwnerAlertStockQueriesService(db);
  }

  async handleTelegramUpdate(secretHeader: unknown, rawBody: unknown): Promise<{ ok: true; action: string }> {
    const expectedSecret = this.telegramClient.getWebhookSecret();
    if (!verifyTelegramWebhookSecret(secretHeader, expectedSecret)) {
      throw new UnauthorizedException({ code: 'INVALID_TELEGRAM_WEBHOOK_SECRET', message: 'Invalid webhook secret' });
    }

    // The chat id resolves which tenant(s) this update belongs to;
    // that resolution is legitimately cross-tenant and runs only
    // after the webhook secret check above.
    return runWithoutTenantScope('owner-alerts:telegram-webhook-chat-tenant-resolve', () =>
      this.handleVerifiedTelegramUpdate(rawBody),
    );
  }

  private async handleVerifiedTelegramUpdate(rawBody: unknown): Promise<{ ok: true; action: string }> {
    const parsed = telegramUpdateSchema.safeParse(rawBody);
    if (!parsed.success) {
      return { ok: true, action: 'ignored_malformed' };
    }

    // INV-CORE6-TELEGRAM-UPDATE-DEDUPE: Telegram retries deliveries;
    // a replayed update_id must not re-run commands/toggles. Bounded
    // LRU (insertion-ordered Map), process-local like the auth cache.
    const updateId = parsed.data.update_id;
    if (typeof updateId === 'number') {
      if (this.seenUpdateIds.has(updateId)) {
        return { ok: true, action: 'ignored_duplicate_update' };
      }
      this.seenUpdateIds.set(updateId, true);
      if (this.seenUpdateIds.size > 1000) {
        const oldest = this.seenUpdateIds.keys().next().value;
        if (oldest !== undefined) this.seenUpdateIds.delete(oldest);
      }
    }

    if (parsed.data.callback_query) {
      return this.handleCallbackQuery(parsed.data.callback_query);
    }

    const msg = parsed.data.message;
    const text = String(msg?.text || '').trim();
    const chatId = msg?.chat?.id != null ? String(msg.chat.id).trim() : '';
    if (!msg || !chatId || !text) {
      return { ok: true, action: 'ignored_non_text' };
    }

    const linkMatch = text.match(/^\/start(?:@\S+)?\s+link_([A-Za-z0-9_-]{12,128})$/i);
    if (linkMatch) {
      return this.handleDeepLinkStart(chatId, linkMatch[1], msg);
    }

    if (/^\/(start|menu)(?:@\S+)?(?:\s|$)/i.test(text)) {
      return this.handleStartOrMenu(chatId, /^\/menu/i.test(text));
    }

    const queryType = resolveQueryTypeFromButton(text);
    if (queryType) {
      const recipients = await this.loadChatRecipients(chatId);
      const active = this.pickActiveRecipient(recipients);
      if (!active) return { ok: true, action: 'ignored_unlinked' };
      if (!isQueryAllowedForRole(active.role, queryType)) {
        await this.telegramClient
          .sendHtmlMessage(chatId, 'عذراً، هذا الاستعلام غير متاح لصلاحية حسابك المربوط.')
          .catch(() => undefined);
        return { ok: true, action: 'query_forbidden_for_role' };
      }
      return this.executeQueryForChat(chatId, active, queryType, { mode: 'send' });
    }

    if (text === TG_BTN_MY_PREFS) {
      return this.handleMyPrefsMenu(chatId);
    }

    if (text === TG_BTN_SWITCH_BRANCH) {
      return this.handleBranchSwitchMenu(chatId);
    }

    return { ok: true, action: 'ignored_command' };
  }

  private async handleDeepLinkStart(
    chatId: string,
    rawToken: string,
    msg: NonNullable<z.infer<typeof telegramUpdateSchema>['message']>,
  ): Promise<{ ok: true; action: string }> {
    const tokenHash = hashOwnerLinkToken(rawToken);
    const username = msg?.from?.username || msg?.chat?.username || null;
    const firstName = msg?.from?.first_name || msg?.chat?.first_name || null;

    try {
      const outcome = await this.db.transaction().execute(async (trx) => {
        const pending = await trx
          .selectFrom('owner_alert_recipients')
          .select(['id', 'tenant_id', 'account_id', 'label', 'recipient_role', 'link_expires_at'])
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

        const activeCountRes = await sql<{ n: string | number }>`
          SELECT COUNT(*) AS n FROM owner_alert_recipients
          WHERE telegram_chat_id = ${chatId} AND status = 'active'
        `.execute(trx);

        return {
          status: 'linked' as const,
          tenantId: pending.tenant_id,
          label: pending.label,
          role: normalizeRecipientRole(pending.recipient_role),
          businessName: String(tenant?.business_name || tenant?.slug || pending.tenant_id),
          activeTenantsCount: Number(activeCountRes.rows?.[0]?.n || 1),
        };
      });

      if (outcome.status === 'linked') {
        this.settingsCache.invalidate(outcome.tenantId);
        this.queryCache.invalidateChat(chatId);
        const welcomeBody =
          outcome.role === 'warehouse_keeper'
            ? `<b>تم ربط حسابك بنجاح كـ أمين مخزن — Z-Systems</b>\n<b>المنشأة:</b> ${escapeHtml(outcome.businessName)}\n<b>التسمية:</b> ${escapeHtml(outcome.label)}\n\nستصلك كشوف التحميل المطلوب سحبها من المخازن للمحل تلقائياً، ويمكنك طلبها فورياً من الزر بالأسفل.`
            : outcome.role === 'purchasing_officer'
              ? `<b>تم ربط حسابك بنجاح كـ مسؤول مشتريات — Z-Systems</b>\n<b>المنشأة:</b> ${escapeHtml(outcome.businessName)}\n<b>التسمية:</b> ${escapeHtml(outcome.label)}\n\nستصلك تقارير النواقص وطلبات المشتريات تلقائياً، ويمكنك الاستعلام عنها فورياً من الأسفل.`
              : `<b>تم ربط حسابك بنجاح برادار المالك — Z-Systems</b>\n<b>المنشأة:</b> ${escapeHtml(outcome.businessName)}\n<b>التسمية:</b> ${escapeHtml(outcome.label)}\n\nستصلك الآن تنبيهات كشف التلاعب اللحظية وملخص إقفال الورديات وتقارير المخزون تلقائياً وبشكل صامت تماماً.\nيمكنك استخدام لوحة الأزرار بالأسفل للاستعلام الفوري والتحكم في إشعاراتك.`;
        void this.telegramClient
          .sendHtmlMessage(chatId, welcomeBody, {
            replyMarkup: buildMainReplyKeyboard(outcome.activeTenantsCount > 1, outcome.role),
          })
          .catch(() => undefined);
        return { ok: true, action: 'linked' };
      }

      if (outcome.status === 'already_linked') {
        const recipients = await this.loadChatRecipients(chatId);
        const active = this.pickActiveRecipient(recipients);
        void this.telegramClient
          .sendHtmlMessage(chatId, 'حساب تليجرام هذا مربوط بالفعل بهذه المنشأة ونشط لاستقبال التنبيهات.', {
            replyMarkup: buildMainReplyKeyboard(recipients.length > 1, active?.role ?? 'owner'),
          })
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

  private async handleStartOrMenu(chatId: string, isMenuCmd: boolean): Promise<{ ok: true; action: string }> {
    const recipients = await this.loadChatRecipients(chatId);
    const active = this.pickActiveRecipient(recipients);
    if (active) {
      await this.telegramClient
        .sendHtmlMessage(
          chatId,
          `<b>لوحة التحكم — Z-Systems</b>\n<b>المنشأة النشطة:</b> ${escapeHtml(active.businessName)}\nاختر من الأزرار بالأسفل للاستعلام الفوري:`,
          { replyMarkup: buildMainReplyKeyboard(recipients.length > 1, active.role) },
        )
        .catch(() => undefined);
      return { ok: true, action: 'menu_sent' };
    }

    if (isMenuCmd) {
      return { ok: true, action: 'ignored_unlinked' };
    }

    await this.telegramClient
      .sendHtmlMessage(
        chatId,
        '<b>مرحباً بك في رادار المالك — Z-Systems</b>\nلربط حسابك واستقبال تنبيهات كشف التلاعب وملخص الورديات، افتح نظام Z-Systems السحابي وامسح رمز الـ QR من داخل <b>الإعدادات ← رادار المالك (تليجرام)</b>.',
      )
      .catch(() => undefined);
    return { ok: true, action: 'welcome_sent' };
  }

  private async handleMyPrefsMenu(chatId: string): Promise<{ ok: true; action: string }> {
    const recipients = await this.loadChatRecipients(chatId);
    const active = this.pickActiveRecipient(recipients);
    if (!active) return { ok: true, action: 'ignored_unlinked' };

    if (active.role === 'warehouse_keeper') {
      await this.telegramClient
        .sendHtmlMessage(chatId, 'عذراً، إعدادات الإشعارات تُدار من قبل المالك لحسابات أمناء المخازن.')
        .catch(() => undefined);
      return { ok: true, action: 'prefs_forbidden_for_role' };
    }

    const bundle = await this.settingsCache.getTenantBundle(active.tenantId, this.db);
    const liveRec = bundle.activeRecipients.find((r) => r.id === active.recipientId);
    const prefs = liveRec ? liveRec.prefs : active.prefs;

    await this.telegramClient
      .sendHtmlMessage(chatId, buildPrefsMenuText(active.businessName, active.label, active.role), {
        replyMarkup: buildPrefsInlineMarkup(active.recipientId, bundle.settings, prefs, active.role),
      })
      .catch(() => undefined);
    return { ok: true, action: 'prefs_menu_sent' };
  }

  private async handleBranchSwitchMenu(chatId: string): Promise<{ ok: true; action: string }> {
    const recipients = await this.loadChatRecipients(chatId);
    const active = this.pickActiveRecipient(recipients);
    if (!active) return { ok: true, action: 'ignored_unlinked' };

    if (recipients.length <= 1) {
      await this.telegramClient
        .sendHtmlMessage(chatId, `حسابك مربوط حالياً بمنشأة واحدة فقط: <b>${escapeHtml(active.businessName)}</b>.`)
        .catch(() => undefined);
      return { ok: true, action: 'single_branch_only' };
    }

    await this.telegramClient
      .sendHtmlMessage(chatId, buildBranchSwitcherText(active.businessName), {
        replyMarkup: buildBranchSwitcherMarkup(recipients, active.recipientId),
      })
      .catch(() => undefined);
    return { ok: true, action: 'branch_menu_sent' };
  }

  private async handleCallbackQuery(
    cb: NonNullable<z.infer<typeof telegramUpdateSchema>['callback_query']>,
  ): Promise<{ ok: true; action: string }> {
    const cbId = cb.id;
    const chatIdRaw = cb.message?.chat?.id ?? cb.from?.id;
    const chatId = chatIdRaw != null ? String(chatIdRaw).trim() : '';
    const messageId = cb.message?.message_id ?? 0;
    if (!chatId) {
      await this.telegramClient.answerCallbackQuery(cbId).catch(() => undefined);
      return { ok: true, action: 'callback_ignored' };
    }

    const recipients = await this.loadChatRecipients(chatId);
    const active = this.pickActiveRecipient(recipients);
    if (!active) {
      await this.telegramClient
        .answerCallbackQuery(cbId, 'حسابك غير مربوط حالياً أو تم إلغاء ربطه.')
        .catch(() => undefined);
      return { ok: true, action: 'callback_unlinked' };
    }

    const parsed = parseTelegramCallbackData(cb.data);
    if (parsed.kind === 'noop') {
      await this.telegramClient.answerCallbackQuery(cbId).catch(() => undefined);
      return { ok: true, action: 'callback_noop' };
    }

    if (parsed.kind === 'locked_pref') {
      await this.telegramClient
        .answerCallbackQuery(cbId, 'تنبيه التخريب الصامت مقفول أمنياً ولا يمكن تعطيله أبداً.')
        .catch(() => undefined);
      return { ok: true, action: 'callback_locked_pref' };
    }

    if (parsed.kind === 'toggle_pref') {
      return this.handleTogglePrefCallback(cbId, chatId, messageId, recipients, parsed.recipientId, parsed.prefKey);
    }

    if (parsed.kind === 'switch_branch') {
      return this.handleSwitchBranchCallback(cbId, chatId, messageId, recipients, parsed.recipientId);
    }

    if (parsed.kind === 'refresh') {
      if (!isQueryAllowedForRole(active.role, parsed.queryType)) {
        await this.telegramClient
          .answerCallbackQuery(cbId, 'هذا الاستعلام غير متاح لصلاحية حسابك.')
          .catch(() => undefined);
        return { ok: true, action: 'callback_query_forbidden_for_role' };
      }
      return this.executeQueryForChat(chatId, active, parsed.queryType, {
        mode: 'edit',
        messageId,
        callbackQueryId: cbId,
      });
    }

    await this.telegramClient.answerCallbackQuery(cbId).catch(() => undefined);
    return { ok: true, action: 'callback_unknown' };
  }

  private async handleTogglePrefCallback(
    cbId: string,
    chatId: string,
    messageId: number,
    recipients: ChatRecipientContext[],
    recipientId: number,
    prefKey: string,
  ): Promise<{ ok: true; action: string }> {
    const target = recipients.find((r) => r.recipientId === recipientId);
    if (!target) {
      await this.telegramClient.answerCallbackQuery(cbId, 'هذا الجهاز غير نشط.').catch(() => undefined);
      return { ok: true, action: 'callback_recipient_mismatch' };
    }

    const bundle = await this.settingsCache.getTenantBundle(target.tenantId, this.db, { bypassCache: true });
    const liveRec = bundle.activeRecipients.find((r) => r.id === recipientId);
    if (!liveRec) {
      await this.telegramClient.answerCallbackQuery(cbId, 'تم إلغاء ربط هذا الجهاز.').catch(() => undefined);
      return { ok: true, action: 'callback_unlinked' };
    }

    const targetRole = normalizeRecipientRole(liveRec.role);
    const toggled = applyPrefToggle(bundle.settings, liveRec.prefs, prefKey, undefined, targetRole);
    if (!toggled.ok) {
      const msg =
        toggled.reason === 'locked'
          ? 'تنبيه التخريب الصامت مقفول أمنياً ولا يمكن تعطيله أبداً.'
          : toggled.reason === 'role_forbidden'
            ? 'هذا التنبيه غير متاح لصلاحية حسابك المربوط.'
            : 'نوع تنبيه غير معروف.';
      await this.telegramClient.answerCallbackQuery(cbId, msg).catch(() => undefined);
      return {
        ok: true,
        action: toggled.reason === 'role_forbidden' ? 'callback_pref_forbidden_for_role' : 'callback_pref_rejected',
      };
    }

    const now = new Date();
    const prefsJson = JSON.stringify(toggled.prefs);
    await sql`
      UPDATE owner_alert_recipients
      SET notification_prefs = ${prefsJson}::jsonb, updated_at = ${now}
      WHERE id = ${recipientId} AND tenant_id = ${target.tenantId}
        AND telegram_chat_id = ${chatId} AND status = 'active'
    `.execute(this.db);

    this.settingsCache.invalidate(target.tenantId);
    this.queryCache.invalidateChat(chatId);

    const meta = prefMetaFor(prefKey as Parameters<typeof prefMetaFor>[0]);
    if (messageId > 0) {
      await this.telegramClient
        .editMessageReplyMarkup(
          chatId,
          messageId,
          buildPrefsInlineMarkup(recipientId, bundle.settings, toggled.prefs, targetRole),
        )
        .catch(() => undefined);
    }
    await this.telegramClient
      .answerCallbackQuery(cbId, `${meta.labelAr}: ${toggled.value ? 'مفعّل ✅' : 'متوقف ❌'}`)
      .catch(() => undefined);

    return { ok: true, action: 'pref_toggled' };
  }

  private async handleSwitchBranchCallback(
    cbId: string,
    chatId: string,
    messageId: number,
    recipients: ChatRecipientContext[],
    recipientId: number,
  ): Promise<{ ok: true; action: string }> {
    const chosen = recipients.find((r) => r.recipientId === recipientId);
    if (!chosen) {
      await this.telegramClient.answerCallbackQuery(cbId, 'المنشأة المختارة غير متاحة.').catch(() => undefined);
      return { ok: true, action: 'callback_branch_invalid' };
    }

    const now = new Date();
    await this.db.transaction().execute(async (trx) => {
      await sql`
        UPDATE owner_alert_recipients
        SET is_query_default = (id = ${recipientId}), updated_at = ${now}
        WHERE telegram_chat_id = ${chatId} AND status = 'active'
      `.execute(trx);
    });

    this.queryCache.invalidateChat(chatId);
    const updated = recipients.map((r) => ({ ...r, isQueryDefault: r.recipientId === recipientId }));

    if (messageId > 0) {
      await this.telegramClient
        .editMessageText(chatId, messageId, buildBranchSwitcherText(chosen.businessName), {
          replyMarkup: buildBranchSwitcherMarkup(updated, recipientId),
        })
        .catch(() => undefined);
    }
    await this.telegramClient
      .answerCallbackQuery(cbId, `تم التبديل إلى: ${chosen.businessName}`)
      .catch(() => undefined);
    return { ok: true, action: 'branch_switched' };
  }

  private async executeQueryForChat(
    chatId: string,
    active: ChatRecipientContext,
    queryType: OwnerAlertQueryType,
    delivery: { mode: 'send' } | { mode: 'edit'; messageId: number; callbackQueryId: string },
  ): Promise<{ ok: true; action: string }> {
    // INV-CORE4-TENANT-OPERATIONAL: no tenant data over Telegram for a
    // suspended/expired tenant, cached replies included.
    const operational = await checkTenantOperational(this.db as never, undefined, active.tenantId);
    if (operational.blocked) {
      await this.telegramClient
        .sendHtmlMessage(chatId, 'تم إيقاف أو انتهاء اشتراك هذه النسخة. تواصل معنا لتفعيل الاشتراك.')
        .catch(() => undefined);
      return { ok: true, action: 'tenant_not_operational' };
    }
    const nowMs = Date.now();
    const replyMarkup = buildQueryRefreshMarkup(queryType);

    // 1. Fresh 45s in-memory cache (role-scoped!) -> 0 DB queries
    const fresh = this.queryCache.getFresh(active.tenantId, queryType, nowMs, active.role);
    if (fresh) {
      await this.deliverQueryReply(chatId, fresh.html, replyMarkup, delivery, 'محدّث (من الذاكرة)');
      return { ok: true, action: 'query_cached' };
    }

    // 2. Per-chat 3s rate limit for uncached DB queries
    if (!this.queryCache.tryAcquireUncachedSlot(chatId, nowMs)) {
      const stale = this.queryCache.getStale(active.tenantId, queryType, nowMs, active.role);
      if (stale) {
        await this.deliverQueryReply(chatId, stale.html, replyMarkup, delivery, 'يرجى الانتظار 3 ثوانٍ للتحديث الجديد');
        return { ok: true, action: 'query_rate_limited_stale' };
      }
      if (delivery.mode === 'edit') {
        await this.telegramClient
          .answerCallbackQuery(delivery.callbackQueryId, 'يرجى الانتظار 3 ثوانٍ قبل طلب استعلام جديد.')
          .catch(() => undefined);
      } else {
        await this.telegramClient
          .sendHtmlMessage(chatId, 'يرجى الانتظار 3 ثوانٍ قبل طلب استعلام جديد.')
          .catch(() => undefined);
      }
      return { ok: true, action: 'query_rate_limited' };
    }

    // 3. Execute bounded read-only query (statement_timeout = 2000ms)
    try {
      const generatedAt = new Date(nowMs);
      const html = await this.runAndFormatQuery(active.tenantId, queryType, generatedAt, active.role);
      this.queryCache.setResult(active.tenantId, queryType, html, nowMs, active.role);
      await this.deliverQueryReply(chatId, html, replyMarkup, delivery, 'تم التحديث ✓');
      return { ok: true, action: 'query_live' };
    } catch (err) {
      this.logger.warn(
        `Owner Radar instant query (${queryType}) failed for tenant ${active.tenantId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      if (delivery.mode === 'edit') {
        await this.telegramClient
          .answerCallbackQuery(delivery.callbackQueryId, 'تعذر جلب البيانات حالياً — حاول بعد لحظات.')
          .catch(() => undefined);
      } else {
        await this.telegramClient
          .sendHtmlMessage(chatId, 'تعذر جلب البيانات في هذه اللحظة. يرجى المحاولة مرة أخرى بعد لحظات.')
          .catch(() => undefined);
      }
      return { ok: true, action: 'query_error' };
    }
  }

  private async deliverQueryReply(
    chatId: string,
    html: string,
    replyMarkup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> },
    delivery: { mode: 'send' } | { mode: 'edit'; messageId: number; callbackQueryId: string },
    toastText: string,
  ): Promise<void> {
    if (delivery.mode === 'edit') {
      if (delivery.messageId > 0) {
        await this.telegramClient
          .editMessageText(chatId, delivery.messageId, html, { replyMarkup })
          .catch(() => undefined);
      }
      await this.telegramClient.answerCallbackQuery(delivery.callbackQueryId, toastText).catch(() => undefined);
      return;
    }
    await this.telegramClient.sendHtmlMessage(chatId, html, { replyMarkup }).catch(() => undefined);
  }

  private async runAndFormatQuery(
    tenantId: string,
    queryType: OwnerAlertQueryType,
    now: Date,
    role: OwnerAlertRecipientRole = 'owner',
  ): Promise<string> {
    const bundle = await this.settingsCache.getTenantBundle(tenantId, this.db);
    const ctx: FormatAlertContext = {
      businessName: bundle.businessName,
      currencySymbol: bundle.currencySymbol,
      moneyDigits: bundle.moneyDigits,
      timeZone: bundle.timeZone,
      occurredAt: now,
    };

    switch (queryType) {
      case 'sales_today':
        return formatSalesTodayQuery(await this.queries.salesToday(tenantId, bundle.timeZone, now), ctx, now);
      case 'cash_shift':
        return formatCashShiftQuery(await this.queries.cashAndShift(tenantId), ctx, now);
      case 'radar_today':
        return formatRadarTodayQuery(
          await this.queries.radarToday(tenantId, bundle.timeZone, bundle.settings.manualDiscountAlertPct, now),
          ctx,
          now,
        );
      case 'stock_low': {
        const plan = await this.stockQueries.computeSmartStockPlan(
          tenantId,
          {
            windowDays: 14,
            targetCoverDays: bundle.settings.stockTargetCoverDays,
            imminentDaysThreshold: bundle.settings.stockImminentDaysThreshold,
            moneyDigits: bundle.moneyDigits,
          },
          now,
        );
        const messages = formatSmartStockMessages(
          plan,
          ctx,
          role,
          {
            includeReplenish: role !== 'purchasing_officer',
            includePurchase: role !== 'warehouse_keeper',
            includeImminent: role !== 'warehouse_keeper',
          },
          { isInstantQuery: true, maxItems: 8 },
        );
        return messages[0] || 'لا توجد نواقص حالياً.';
      }
      case 'credit_suppliers':
        return formatCreditSuppliersQuery(
          await this.queries.creditAndSuppliers(tenantId, bundle.timeZone, now),
          ctx,
          now,
        );
    }
  }

  private async loadChatRecipients(chatId: string): Promise<ChatRecipientContext[]> {
    const cached = this.queryCache.getChatContext(chatId);
    if (cached) return cached;

    const rows = await sql<Record<string, unknown>>`
      SELECT r.id, r.tenant_id, r.account_id, r.label, r.recipient_role, r.notification_prefs, r.is_query_default,
             t.business_name, t.slug
      FROM owner_alert_recipients r
      LEFT JOIN tenants t ON t.id = r.tenant_id
      WHERE r.telegram_chat_id = ${chatId} AND r.status = 'active'
      ORDER BY r.is_query_default DESC, r.id ASC
      LIMIT 25
    `.execute(this.db);

    const list: ChatRecipientContext[] = rows.rows.map((r) => ({
      recipientId: Number(r.id),
      tenantId: String(r.tenant_id),
      accountId: String(r.account_id || r.tenant_id),
      label: String(r.label || 'المالك'),
      role: normalizeRecipientRole(r.recipient_role),
      businessName: String(r.business_name || r.slug || r.tenant_id),
      isQueryDefault: r.is_query_default === true,
      prefs: normalizePrefs(r.notification_prefs),
    }));

    this.queryCache.setChatContext(chatId, list);
    return list;
  }

  private pickActiveRecipient(recipients: ChatRecipientContext[]): ChatRecipientContext | null {
    if (recipients.length === 0) return null;
    return recipients.find((r) => r.isQueryDefault) ?? recipients[0];
  }
}

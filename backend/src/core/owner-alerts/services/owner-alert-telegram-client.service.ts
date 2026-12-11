import { Injectable, Logger } from '@nestjs/common';

export type TelegramSendResult =
  | { ok: true }
  | { ok: false; kind: 'not_configured'; message: string }
  | { ok: false; kind: 'blocked_by_user'; statusCode: number; message: string }
  | { ok: false; kind: 'rate_limited'; statusCode: number; retryAfterSeconds: number; message: string }
  | { ok: false; kind: 'permanent_error'; statusCode: number; message: string }
  | { ok: false; kind: 'transient_error'; statusCode?: number; message: string };

/**
 * Dedicated Telegram Bot API client for Owner Digest & Anti-Fraud Alerts.
 * Strictly isolated from DevOps `TELEGRAM_BOT_TOKEN` via `OWNER_ALERTS_TELEGRAM_BOT_TOKEN`.
 */
@Injectable()
export class OwnerAlertTelegramClientService {
  private readonly logger = new Logger(OwnerAlertTelegramClientService.name);
  private static readonly REQUEST_TIMEOUT_MS = 8_000;

  getBotToken(): string {
    return String(process.env.OWNER_ALERTS_TELEGRAM_BOT_TOKEN || '').trim();
  }

  getBotUsername(): string {
    return String(process.env.OWNER_ALERTS_TELEGRAM_BOT_USERNAME || '')
      .trim()
      .replace(/^@/, '');
  }

  getWebhookSecret(): string {
    return String(process.env.OWNER_ALERTS_TELEGRAM_WEBHOOK_SECRET || '').trim();
  }

  isBotConfigured(): boolean {
    return Boolean(this.getBotToken() && this.getBotUsername());
  }

  buildDeepLinkUrl(rawToken: string): string {
    const username = this.getBotUsername();
    if (!username) return '';
    return `https://t.me/${username}?start=link_${rawToken}`;
  }

  async sendHtmlMessage(chatId: string, htmlText: string): Promise<TelegramSendResult> {
    const token = this.getBotToken();
    if (!token) {
      return { ok: false, kind: 'not_configured', message: 'OWNER_ALERTS_TELEGRAM_BOT_TOKEN not configured' };
    }

    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: htmlText.slice(0, 4096),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(OwnerAlertTelegramClientService.REQUEST_TIMEOUT_MS),
      });

      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        description?: string;
        error_code?: number;
        parameters?: { retry_after?: number };
      };

      if (response.ok && data.ok) {
        return { ok: true };
      }

      const statusCode = Number(data.error_code || response.status || 0);
      const description = this.sanitizeError(data.description || `HTTP ${response.status}`);

      if (statusCode === 403 || /blocked by the user|user is deactivated|chat not found/i.test(description)) {
        return { ok: false, kind: 'blocked_by_user', statusCode: statusCode || 403, message: description };
      }

      if (statusCode === 429) {
        const retryAfterSeconds = Math.max(1, Math.min(300, Number(data.parameters?.retry_after || 15)));
        return { ok: false, kind: 'rate_limited', statusCode: 429, retryAfterSeconds, message: description };
      }

      if (statusCode >= 400 && statusCode < 500 && statusCode !== 408) {
        return { ok: false, kind: 'permanent_error', statusCode, message: description };
      }

      return { ok: false, kind: 'transient_error', statusCode, message: description };
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const safeMessage = this.sanitizeError(rawMessage);
      this.logger.warn(`Owner alerts Telegram network failure for chat ${chatId}: ${safeMessage}`);
      return { ok: false, kind: 'transient_error', message: safeMessage };
    }
  }

  private sanitizeError(raw: string): string {
    return String(raw || 'Telegram API error')
      .replace(/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, '[REDACTED_BOT_TOKEN]')
      .slice(0, 240);
  }
}

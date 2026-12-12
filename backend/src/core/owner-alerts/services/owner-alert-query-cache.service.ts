import { Injectable } from '@nestjs/common';
import { OwnerAlertSettingsCacheService } from './owner-alert-settings-cache.service';
import type { OwnerAlertPrefs, OwnerAlertRecipientRole } from '../engines/owner-alert-prefs.engine';

export const OWNER_ALERT_QUERY_TTL_MS = 45_000;
export const OWNER_ALERT_QUERY_STALE_MAX_MS = 10 * 60_000;
export const OWNER_ALERT_QUERY_RATE_LIMIT_MS = 3_000;
const MAX_RESULT_ENTRIES = 1_000;
const MAX_CONTEXT_ENTRIES = 2_000;
const MAX_RATE_ENTRIES = 5_000;
const CONTEXT_TTL_MS = 45_000;

export type OwnerAlertQueryType = 'sales_today' | 'cash_shift' | 'radar_today' | 'stock_low' | 'credit_suppliers';

export interface CachedQueryResult {
  html: string;
  generatedAt: number;
  expiresAt: number;
}

export interface ChatRecipientContext {
  recipientId: number;
  tenantId: string;
  accountId: string;
  label: string;
  role: OwnerAlertRecipientRole;
  businessName: string;
  isQueryDefault: boolean;
  prefs: OwnerAlertPrefs | null;
}

interface ChatContextEntry {
  recipients: ChatRecipientContext[];
  expiresAt: number;
}

/**
 * Pure in-memory protection layer for Telegram instant queries (no DB access):
 *  - result cache: TTL 45s per (tenant_id, query_type), LRU-capped;
 *  - chat context cache: chat_id -> active recipients (so spamming a button costs 0 queries);
 *  - per-chat rate limit: at most one UNCACHED query every 3 seconds.
 */
@Injectable()
export class OwnerAlertQueryCacheService {
  private readonly results = new Map<string, CachedQueryResult>();
  private readonly contexts = new Map<string, ChatContextEntry>();
  private readonly lastUncachedAt = new Map<string, number>();

  constructor(settingsCache: OwnerAlertSettingsCacheService) {
    settingsCache.onInvalidate((tenantId) => this.invalidateTenant(tenantId));
  }

  private key(tenantId: string, type: OwnerAlertQueryType, role: OwnerAlertRecipientRole = 'owner'): string {
    return `${tenantId}\u0000${type}\u0000${role}`;
  }

  getFresh(
    tenantId: string,
    type: OwnerAlertQueryType,
    now = Date.now(),
    role: OwnerAlertRecipientRole = 'owner',
  ): CachedQueryResult | undefined {
    const k = this.key(tenantId, type, role);
    const hit = this.results.get(k);
    if (!hit) return undefined;
    if (now >= hit.expiresAt) return undefined;
    // LRU touch
    this.results.delete(k);
    this.results.set(k, hit);
    return hit;
  }

  /** Expired-but-recent copy, served when the per-chat rate limit blocks a fresh query. */
  getStale(
    tenantId: string,
    type: OwnerAlertQueryType,
    now = Date.now(),
    role: OwnerAlertRecipientRole = 'owner',
  ): CachedQueryResult | undefined {
    const hit = this.results.get(this.key(tenantId, type, role));
    if (!hit) return undefined;
    return now - hit.generatedAt <= OWNER_ALERT_QUERY_STALE_MAX_MS ? hit : undefined;
  }

  setResult(
    tenantId: string,
    type: OwnerAlertQueryType,
    html: string,
    now = Date.now(),
    role: OwnerAlertRecipientRole = 'owner',
  ): CachedQueryResult {
    const k = this.key(tenantId, type, role);
    const entry: CachedQueryResult = { html, generatedAt: now, expiresAt: now + OWNER_ALERT_QUERY_TTL_MS };
    this.results.delete(k);
    this.results.set(k, entry);
    while (this.results.size > MAX_RESULT_ENTRIES) {
      const oldest = this.results.keys().next().value;
      if (oldest === undefined) break;
      this.results.delete(oldest);
    }
    return entry;
  }

  /** `true` => the caller may run ONE uncached query now; the slot is consumed atomically. */
  tryAcquireUncachedSlot(chatId: string, now = Date.now()): boolean {
    const last = this.lastUncachedAt.get(chatId);
    if (last !== undefined && now - last < OWNER_ALERT_QUERY_RATE_LIMIT_MS) return false;
    this.lastUncachedAt.delete(chatId);
    this.lastUncachedAt.set(chatId, now);
    if (this.lastUncachedAt.size > MAX_RATE_ENTRIES) {
      for (const [id, at] of this.lastUncachedAt) {
        if (now - at > 60_000) this.lastUncachedAt.delete(id);
        if (this.lastUncachedAt.size <= MAX_RATE_ENTRIES) break;
      }
    }
    return true;
  }

  getChatContext(chatId: string, now = Date.now()): ChatRecipientContext[] | undefined {
    const hit = this.contexts.get(chatId);
    if (!hit || now >= hit.expiresAt) return undefined;
    return hit.recipients;
  }

  setChatContext(chatId: string, recipients: ChatRecipientContext[], now = Date.now()): void {
    this.contexts.delete(chatId);
    this.contexts.set(chatId, { recipients, expiresAt: now + CONTEXT_TTL_MS });
    while (this.contexts.size > MAX_CONTEXT_ENTRIES) {
      const oldest = this.contexts.keys().next().value;
      if (oldest === undefined) break;
      this.contexts.delete(oldest);
    }
  }

  invalidateChat(chatId: string): void {
    this.contexts.delete(chatId);
  }

  /** `null` clears every chat context (global settings reset). Query results are unaffected. */
  invalidateTenant(tenantId: string | null): void {
    if (tenantId === null) {
      this.contexts.clear();
      return;
    }
    for (const [chatId, entry] of this.contexts) {
      if (entry.recipients.some((r) => r.tenantId === tenantId)) this.contexts.delete(chatId);
    }
  }

  /** Periodic cleanup so abandoned tenants never pin memory. */
  sweep(now = Date.now()): void {
    for (const [k, v] of this.results) {
      if (now - v.generatedAt > OWNER_ALERT_QUERY_STALE_MAX_MS) this.results.delete(k);
    }
    for (const [k, v] of this.contexts) {
      if (now >= v.expiresAt) this.contexts.delete(k);
    }
    for (const [k, at] of this.lastUncachedAt) {
      if (now - at > 60_000) this.lastUncachedAt.delete(k);
    }
  }

  size(): { results: number; contexts: number; rate: number } {
    return { results: this.results.size, contexts: this.contexts.size, rate: this.lastUncachedAt.size };
  }
}

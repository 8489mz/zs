'use strict';

const fs = require('fs');
const path = require('path');
const {
  cleanGreeting,
  normalizeActiveThemeId,
  normalizeThemeId,
  resolveElectronSeasonalTheme,
} = require('./seasonal-theme-calendar.cjs');
const { getSplashThemeDescriptor } = require('./seasonal-splash-themes.cjs');

const DEFAULT_REMOTE_CONFIG_URL = 'https://app.zsystemai.com/api/public/seasonal-theme';
const FILE_NAME = 'seasonal-theme.json';

function createDefaultState() {
  return {
    useOriginalTheme: false,
    adminPreviewTheme: null,
    remoteConfig: null,
    lastSyncedAt: null,
  };
}

function sanitizeRemoteConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const active = normalizeActiveThemeId(raw.activeTheme);
  const activeTheme = active || 'none';
  const startsAt = typeof raw.startsAt === 'string' && raw.startsAt.trim() ? raw.startsAt.trim().slice(0, 40) : null;
  const endsAt = typeof raw.endsAt === 'string' && raw.endsAt.trim() ? raw.endsAt.trim().slice(0, 40) : null;
  const customGreetingAr = cleanGreeting(raw.customGreetingAr) || null;
  const customGreetingEn = cleanGreeting(raw.customGreetingEn) || null;
  const updatedAt =
    typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim().slice(0, 40) : null;

  return {
    activeTheme,
    startsAt,
    endsAt,
    customGreetingAr,
    customGreetingEn,
    updatedAt,
  };
}

function sanitizeStoredState(raw) {
  if (!raw || typeof raw !== 'object') return createDefaultState();
  return {
    useOriginalTheme: raw.useOriginalTheme === true,
    adminPreviewTheme: normalizeThemeId(raw.adminPreviewTheme),
    remoteConfig: sanitizeRemoteConfig(raw.remoteConfig),
    lastSyncedAt:
      typeof raw.lastSyncedAt === 'string' && raw.lastSyncedAt.trim()
        ? raw.lastSyncedAt.trim().slice(0, 40)
        : null,
  };
}

class SeasonalThemeStore {
  constructor(userDataPath) {
    this.filePath = path.join(userDataPath, FILE_NAME);
    this.state = this._loadSafe();
  }

  _loadSafe() {
    try {
      if (!fs.existsSync(this.filePath)) {
        return createDefaultState();
      }
      const rawText = fs.readFileSync(this.filePath, 'utf8');
      if (!rawText || !rawText.trim()) {
        return createDefaultState();
      }
      const parsed = JSON.parse(rawText);
      return sanitizeStoredState(parsed);
    } catch (err) {
      console.warn('[ELECTRON] seasonal-theme.json corrupted or unreadable; falling back safely:', err.message);
      return createDefaultState();
    }
  }

  _saveAtomic(nextState) {
    const sanitized = sanitizeStoredState(nextState);
    const tmpPath = `${this.filePath}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify(sanitized, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.filePath);
      this.state = sanitized;
      return true;
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
      console.warn('[ELECTRON] Failed to persist seasonal-theme.json:', err.message);
      this.state = sanitized;
      return false;
    }
  }

  getState() {
    return { ...this.state };
  }

  resolveSplashContext(now = new Date()) {
    const resolved = resolveElectronSeasonalTheme(this.state, now);
    const descriptor = getSplashThemeDescriptor(resolved.effectiveTheme, resolved.customGreetingAr);
    return {
      ...resolved,
      windowBg: descriptor.windowBg,
      greetingAr: descriptor.greetingAr,
    };
  }

  updateState(patch) {
    if (!patch || typeof patch !== 'object') {
      return this.getState();
    }
    const next = { ...this.state };
    if (typeof patch.useOriginalTheme === 'boolean') {
      next.useOriginalTheme = patch.useOriginalTheme;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'adminPreviewTheme')) {
      next.adminPreviewTheme = patch.adminPreviewTheme ? normalizeThemeId(patch.adminPreviewTheme) : null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'remoteConfig')) {
      next.remoteConfig = patch.remoteConfig ? sanitizeRemoteConfig(patch.remoteConfig) : null;
    }
    if (typeof patch.lastSyncedAt === 'string') {
      next.lastSyncedAt = patch.lastSyncedAt;
    }
    this._saveAtomic(next);
    return this.getState();
  }

  /**
   * Non-blocking background sync from SaaS public endpoint with strict short timeout.
   * Never delays boot, silently tolerates offline mode, timeouts, and captive portals.
   */
  async syncFromRemote(options = {}) {
    const endpoint =
      (typeof options.url === 'string' && options.url.trim()) ||
      (typeof process.env.ZS_SEASONAL_THEME_URL === 'string' && process.env.ZS_SEASONAL_THEME_URL.trim()) ||
      DEFAULT_REMOTE_CONFIG_URL;
    const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(500, Math.min(options.timeoutMs, 5000)) : 2500;
    const fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : global.fetch;
    if (typeof fetchFn !== 'function') {
      return { synced: false, state: this.getState() };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(endpoint, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res || !res.ok) {
        return { synced: false, state: this.getState() };
      }
      const text = (await res.text()).trim();
      // Guard against ISP/captive-portal HTML responses
      if (!text.startsWith('{')) {
        return { synced: false, state: this.getState() };
      }
      const parsed = JSON.parse(text);
      const remoteConfig = sanitizeRemoteConfig(parsed);
      if (!remoteConfig) {
        return { synced: false, state: this.getState() };
      }
      const updated = this.updateState({
        remoteConfig,
        lastSyncedAt: new Date().toISOString(),
      });
      return { synced: true, state: updated };
    } catch {
      return { synced: false, state: this.getState() };
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = {
  DEFAULT_REMOTE_CONFIG_URL,
  SeasonalThemeStore,
  createDefaultState,
  sanitizeRemoteConfig,
  sanitizeStoredState,
};

import type { Response } from 'express';
import { isDesktopRuntimeMode } from '../../../config/app-mode';

/**
 * Never let a client-supplied Host/X-Forwarded-Host disable the Secure attribute
 * for Cloud SaaS cookies. Plain HTTP loopback is a desktop-only exception.
 */
export function isLocalAuthCookieHost(appMode: unknown, hostHeader: unknown): boolean {
  if (!isDesktopRuntimeMode(appMode)) return false;
  const host = String(hostHeader || '')
    .split(',')[0]
    .trim()
    .toLowerCase()
    .split(':')[0];
  if (
    ['localhost', '127.0.0.1', '0.0.0.0'].includes(host) ||
    String(hostHeader || '')
      .trim()
      .toLowerCase()
      .startsWith('[::1]')
  ) {
    return true;
  }
  // LAN server mode: shop PCs reach the desktop backend over plain HTTP on a
  // private address or mDNS name. A Secure cookie would never be sent back,
  // so login loops forever. Desktop-only (guarded above); cloud never relaxes.
  if (host.endsWith('.local')) return true;
  const octets = host.split('.').map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (octets.length !== 4 || octets.some((n) => !Number.isFinite(n) || n > 255)) return false;
  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Cookie options for a local/LAN desktop host: HttpOnly, Lax, not Secure. */
export function localDesktopCookieSameSite(isLocal: boolean, configured: unknown): 'lax' | 'strict' | 'none' {
  if (isLocal) return 'lax';
  return configured === 'strict' || configured === 'none' ? configured : 'lax';
}

/** HttpOnly cookie carrying the platform session to return to after
 * SaaS impersonation. Path-scoped to the saas-admin API so it rides
 * only the exit call, never tenant traffic, and never readable by
 * page JS (no localStorage, no JSON). Owned here so sessions logout
 * can clear it without importing the saas-admin module. */
export const IMPERSONATION_RETURN_COOKIE = 'zs_impersonation_return';

type CookieSameSite = 'lax' | 'strict' | 'none';

export const LEGACY_AUTH_COOKIE_NAMES = [
  'session_id',
  'csrf_token',
  'zs_session',
  'zs_csrf_token',
  'zs_dev_session',
  'zs_dev_csrf_token',
] as const;

export type AuthCookieCleanupConfig = {
  sessionCookieName?: string;
  csrfCookieName?: string;
  sameSite?: CookieSameSite;
  secure?: boolean;
  domain?: string;
};

function uniqueCookieNames(config: AuthCookieCleanupConfig): string[] {
  const names = new Set<string>(LEGACY_AUTH_COOKIE_NAMES);
  const sessionCookieName = String(config.sessionCookieName || '').trim();
  const csrfCookieName = String(config.csrfCookieName || '').trim();
  if (sessionCookieName) names.add(sessionCookieName);
  if (csrfCookieName) names.add(csrfCookieName);
  return [...names];
}

export function clearKnownAuthCookies(res: Response, config: AuthCookieCleanupConfig): void {
  const sameSite = config.sameSite ?? 'lax';
  const secure = config.secure === true;
  const domain = String(config.domain || '').trim() || undefined;
  const cookieOptions = {
    httpOnly: true,
    sameSite,
    secure,
    path: '/',
    ...(domain ? { domain } : {}),
  };
  const csrfCookieOptions = {
    ...cookieOptions,
    httpOnly: false,
  };

  for (const name of uniqueCookieNames(config)) {
    const normalized = name.toLowerCase();
    const isCsrfCookie = normalized.includes('csrf');
    res.clearCookie(name, isCsrfCookie ? csrfCookieOptions : cookieOptions);
  }
}

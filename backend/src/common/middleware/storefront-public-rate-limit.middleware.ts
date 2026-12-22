import { HttpException, HttpStatus, Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Response } from 'express';
import type { RequestWithAuth } from '../../core/auth/interfaces/request-with-auth.interface';
import { InMemoryRateLimitService } from '../security/in-memory-rate-limit.service';

// O60: the public storefront write routes had no rate limit at all. One script could create
// thousands of fake orders (each one a WhatsApp notification to the owner and, for dine-in, a kitchen
// ticket), flood product reviews, or brute-force coupon codes through /coupons/validate.
//
// Limits are per client IP and per store. Reads (catalog, product pages) are not limited here.

export interface StorefrontRateRule {
  bucket: string;
  limit: number;
  windowSeconds: number;
}

const RULES: Array<{ method: string; pattern: RegExp; rule: StorefrontRateRule }> = [
  {
    method: 'POST',
    pattern: /^\/api\/storefront\/([^/]+)\/orders$/,
    rule: { bucket: 'order-create', limit: 30, windowSeconds: 600 },
  }, // restaurant guests often share one Wi-Fi IP
  {
    method: 'POST',
    pattern: /^\/api\/storefront\/([^/]+)\/coupons\/validate$/,
    rule: { bucket: 'coupon-validate', limit: 20, windowSeconds: 600 },
  },
  {
    method: 'POST',
    pattern: /^\/api\/storefront\/([^/]+)\/products\/[^/]+\/reviews$/,
    rule: { bucket: 'review', limit: 5, windowSeconds: 3600 },
  },
  {
    method: 'POST',
    pattern: /^\/api\/storefront\/([^/]+)\/abandoned-cart$/,
    rule: { bucket: 'abandoned-cart', limit: 30, windowSeconds: 600 },
  },
  {
    method: 'POST',
    pattern: /^\/api\/storefront\/([^/]+)\/orders\/lookup$/,
    rule: { bucket: 'order-access', limit: 120, windowSeconds: 600 },
  },
  {
    method: 'POST',
    pattern: /^\/api\/storefront\/([^/]+)\/orders\/[^/]+\/(cancel|payment-session|mock-pay)$/,
    rule: { bucket: 'order-access', limit: 120, windowSeconds: 600 },
  },
  {
    method: 'PUT',
    pattern: /^\/api\/storefront\/([^/]+)\/orders\/[^/]+$/,
    rule: { bucket: 'order-access', limit: 120, windowSeconds: 600 },
  },
];

/**
 * Every controller is mounted twice (`api/...` and `api/v1/...`), so a
 * rate-limit rule written against the unversioned path must see the
 * versioned alias as the same route — otherwise `/api/v1/...` walks
 * straight past the scoped limiter (and, where the path is part of the
 * bucket key, gets a second, separate budget). Normalize before any
 * classification or bucket-key use; never rewrite the request itself.
 */
export function normalizeApiVersionPath(path: string): string {
  return String(path || '').replace(/^\/api\/v1\//, '/api/');
}

/** Which limit (if any) applies to a public storefront request. Webhooks and admin routes never match. */
export function classifyStorefrontPublicRequest(
  method: string,
  path: string,
): { slug: string; rule: StorefrontRateRule } | null {
  const cleanPath = normalizeApiVersionPath(
    String(path || '')
      .split('?')[0]
      .replace(/\/+$/, ''),
  );
  const upper = String(method || '').toUpperCase();
  if (/^\/api\/storefront\/(admin|webhooks|marketplaces)(\/|$)/.test(cleanPath)) return null;
  for (const entry of RULES) {
    if (entry.method !== upper) continue;
    const m = cleanPath.match(entry.pattern);
    if (m) return { slug: String(m[1] || '').toLowerCase(), rule: entry.rule };
  }
  return null;
}

/**
 * Prompt 3 [C26/SA10]: documented proxy allowlist for X-Real-IP.
 * Default: loopback + RFC1918/ULA private peers (the nginx on this
 * host and the docker bridge). Operators can narrow it to exact
 * proxy addresses with ZS_TRUSTED_PROXY_IPS (comma-separated IPs or
 * IPv4 CIDRs); when set, ONLY those peers may speak for a client.
 */
export function trustedProxyAllowlist(env: NodeJS.ProcessEnv = process.env): string[] {
  return String(env.ZS_TRUSTED_PROXY_IPS || '')
    .split(',')
    .map((entry) => entry.trim().replace(/^::ffff:/, ''))
    .filter(Boolean);
}

function ipv4InCidr(ip: string, cidr: string): boolean {
  const [base, prefixRaw] = cidr.split('/');
  const prefix = Number(prefixRaw);
  const toInt = (value: string): number | null => {
    const parts = value.split('.');
    if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
    return parts.reduce((acc, part) => acc * 256 + Number(part), 0) >>> 0;
  };
  const ipInt = toInt(ip);
  const baseInt = toInt(base);
  if (ipInt === null || baseInt === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function isTrustedProxyAddress(ip: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const v = ip.replace(/^::ffff:/, '');
  const allowlist = trustedProxyAllowlist(env);
  if (allowlist.length > 0) {
    return allowlist.some((entry) => (entry.includes('/') ? ipv4InCidr(v, entry) : entry === v));
  }
  return (
    v === '127.0.0.1' ||
    v === '::1' ||
    /^10\./.test(v) ||
    /^192\.168\./.test(v) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(v) ||
    /^f[cd][0-9a-f]{2}:/i.test(v)
  );
}

function isProxyAddress(ip: string): boolean {
  return isTrustedProxyAddress(ip);
}

/**
 * The app runs behind nginx (deploy/nginx/gateway.conf sets `X-Real-IP $remote_addr`), and Express is
 * not configured with `trust proxy`, so `req.ip` is nginx's own address for every customer — one bucket
 * for a whole store. X-Real-IP is trusted ONLY when the direct peer is a loopback/private address
 * (the documented proxy allowlist above; ZS_TRUSTED_PROXY_IPS narrows it to exact proxies);
 * a client talking to the app directly cannot forge its way past its own IP.
 */
export function resolveClientIp(directIp: string | undefined, realIpHeader: string | string[] | undefined): string {
  const peer = String(directIp || '').trim() || 'unknown';
  const header = Array.isArray(realIpHeader) ? realIpHeader[0] : realIpHeader;
  const real = String(header || '').trim();
  if (real && isProxyAddress(peer) && /^[0-9a-fA-F.:]{3,45}$/.test(real)) return real;
  return peer;
}

@Injectable()
export class StorefrontPublicRateLimitMiddleware implements NestMiddleware {
  constructor(private readonly rateLimitService: InMemoryRateLimitService) {}

  async use(req: RequestWithAuth, res: Response, next: NextFunction): Promise<void> {
    const match = classifyStorefrontPublicRequest(req.method, String(req.originalUrl || req.url || ''));
    if (!match) {
      next();
      return;
    }

    const ip = resolveClientIp(req.ip || req.socket?.remoteAddress, req.headers['x-real-ip']);
    const { rule, slug } = match;
    const result = await this.rateLimitService.hit(
      `storefront:${rule.bucket}:${slug}:${ip}`,
      rule.limit,
      rule.windowSeconds,
    );

    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      throw new HttpException(
        'عدد كبير من المحاولات خلال وقت قصير، يرجى المحاولة بعد قليل.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    next();
  }
}

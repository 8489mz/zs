import type { Kysely } from 'kysely';
import { AppError } from '../../../common/errors/app-error';
import { AuthCacheService } from '../services/auth-cache.service';
import { isPlatformTenantId } from './tenant-boundary';
import { isDesktopRuntimeMode } from '../../../config/app-mode';

/**
 * INV-PORTAL-TENANT-STATUS-ENFORCED: the single tenant-status rule for
 * every portal surface (driver, employee, mobile attendance, freight
 * customer), shared by all four verifiers and all portal login paths.
 *
 * The decision mirrors SessionService.assertTenantLoginAllowed
 * (suspended / expired / expired-trial / active-without-a-live
 * subscription, with the same Arabic messages and the same 60s
 * tenant-allowed cache pattern) but is strictly READ-ONLY: it never
 * flips a tenant or subscription row to 'expired'. Those writes stay
 * with the main-session path, which owns them. A portal check must
 * never mutate billing state as a side effect of a token check.
 *
 * Unknown tenants and platform tenants are allowed, exactly like the
 * main-session check. A cached denial reports the generic
 * TENANT_NOT_ALLOWED code because the cache no longer knows which
 * status produced it; a fresh read reports the specific code.
 */
export type PortalTenantDecision = {
  blocked: boolean;
  code: string | null;
  message: string | null;
};

const ALLOWED: PortalTenantDecision = { blocked: false, code: null, message: null };

function blocked(code: string, message: string): PortalTenantDecision {
  return { blocked: true, code, message };
}

async function decidePortalTenantStatus(db: Kysely<any>, tenantId: string): Promise<PortalTenantDecision> {
  const tenant = await db
    .selectFrom('tenants')
    .select(['id', 'status', 'trial_ends_at'])
    .where('id', '=', tenantId)
    .executeTakeFirst();
  if (!tenant) return ALLOWED;

  const status = String(tenant.status || '');
  if (status === 'suspended') {
    return blocked('TENANT_SUSPENDED', 'تم إيقاف هذه النسخة. تواصل مع الدعم لتفعيلها.');
  }
  if (status === 'expired') {
    return blocked('TENANT_EXPIRED', 'انتهى اشتراك هذه النسخة. تواصل معنا لتفعيل الاشتراك.');
  }

  const now = new Date();
  if (status === 'trial' && new Date(tenant.trial_ends_at) <= now) {
    return blocked('TENANT_TRIAL_EXPIRED', 'انتهت الفترة التجريبية لهذه النسخة. تواصل معنا لتفعيل الاشتراك.');
  }

  if (status === 'active') {
    const subscription = await db
      .selectFrom('tenant_subscriptions')
      .selectAll()
      .where('tenant_id', '=', tenant.id)
      .where('status', 'in', ['active', 'past_due'])
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    if (!subscription) {
      return blocked('TENANT_EXPIRED', 'لا يوجد اشتراك فعال لهذه النسخة. تواصل معنا لتفعيل الاشتراك.');
    }
    if (new Date(subscription.ends_at) <= now) {
      const graceEndsAt = subscription.grace_ends_at
        ? new Date(subscription.grace_ends_at)
        : new Date(subscription.ends_at);
      if (graceEndsAt <= now) {
        return blocked('TENANT_EXPIRED', 'انتهى اشتراك هذه النسخة وانتهت فترة السماح. تواصل معنا لتفعيل الاشتراك.');
      }
    }
  }

  return ALLOWED;
}

export async function checkPortalTenantStatus(
  db: Kysely<any>,
  authCache: AuthCacheService | undefined,
  tenantId: string,
): Promise<PortalTenantDecision> {
  const normalized = String(tenantId ?? '').trim();
  if (!normalized) return ALLOWED;

  if (isPlatformTenantId(normalized)) {
    authCache?.setTenantAllowed(normalized, true);
    return ALLOWED;
  }

  const cached = authCache?.isTenantAllowed(normalized);
  if (cached === true) return ALLOWED;
  if (cached === false) {
    return blocked('TENANT_NOT_ALLOWED', 'تم إيقاف أو انتهاء اشتراك هذه النسخة.');
  }

  const decision = await decidePortalTenantStatus(db, normalized);
  authCache?.setTenantAllowed(normalized, !decision.blocked);
  return decision;
}

/** Throw when the tenant may not use the portals (login + token paths). */
export async function assertPortalTenantAllowed(
  db: Kysely<any>,
  authCache: AuthCacheService | undefined,
  tenantId: string,
): Promise<void> {
  const decision = await checkPortalTenantStatus(db, authCache, tenantId);
  if (decision.blocked) {
    throw new AppError(
      decision.message || 'تم إيقاف أو انتهاء اشتراك هذه النسخة.',
      decision.code || 'TENANT_NOT_ALLOWED',
      401,
    );
  }
}

/** Boolean form for the finish-and-settle path, which must not throw. */
export async function isPortalTenantBlocked(
  db: Kysely<any>,
  authCache: AuthCacheService | undefined,
  tenantId: string,
): Promise<boolean> {
  return (await checkPortalTenantStatus(db, authCache, tenantId)).blocked;
}

/**
 * INV-CORE4-TENANT-OPERATIONAL: the one operational-status rule for
 * non-session surfaces that act for a tenant — public storefront,
 * owner-alert emission/dispatch, WhatsApp gateway sends/webhooks.
 * A suspended / expired / trial-expired / subscription-less tenant
 * must not take storefront orders, receive owner alerts, or send
 * WhatsApp messages just because those paths never resolve a session.
 * Desktop-local runtimes and the platform tenant are exempt exactly
 * as in SessionService.assertTenantLoginAllowed (a desktop copy has
 * no SaaS subscription to expire). Read-only, like the portal check.
 */
export async function checkTenantOperational(
  db: Kysely<any>,
  authCache: AuthCacheService | undefined,
  tenantId: string,
): Promise<PortalTenantDecision> {
  const normalized = String(tenantId ?? '').trim();
  if (!normalized) return blocked('TENANT_NOT_ALLOWED', 'تم إيقاف أو انتهاء اشتراك هذه النسخة.');
  if (isPlatformTenantId(normalized) || isDesktopRuntimeMode(process.env.APP_MODE)) {
    return ALLOWED;
  }
  return checkPortalTenantStatus(db, authCache, normalized);
}

/** Throw when the tenant may not operate on non-session surfaces. */
export async function assertTenantOperational(
  db: Kysely<any>,
  authCache: AuthCacheService | undefined,
  tenantId: string,
): Promise<void> {
  const decision = await checkTenantOperational(db, authCache, tenantId);
  if (decision.blocked) {
    throw new AppError(
      decision.message || 'تم إيقاف أو انتهاء اشتراك هذه النسخة.',
      decision.code || 'TENANT_NOT_ALLOWED',
      403,
    );
  }
}

/**
 * Portal feature gate: driver (deliveryReps), employee/mobile (hr)
 * and freight-customer (maritime_freight) portals have no session
 * plan, so their token services assert the feature here. Platform /
 * desktop-local tenants and legacy tenant ids with no tenants row
 * (pre-SaaS desktop data) are exempt exactly as in the operational
 * check; a real tenant without the feature fails closed.
 */
export async function assertTenantFeature(db: Kysely<any>, tenantId: string, featureCode: string): Promise<void> {
  const normalized = String(tenantId ?? '').trim();
  if (!normalized) return;
  if (isPlatformTenantId(normalized) || isDesktopRuntimeMode(process.env.APP_MODE)) return;
  const tenant = await db
    .selectFrom('tenants')
    .select(['id'])
    .where('id', '=', normalized)
    .executeTakeFirst()
    .catch(() => undefined);
  if (!tenant) return;
  const { tenantHasFeature } = await import('../services/plan-feature.service');
  if (!(await tenantHasFeature(db, normalized, featureCode))) {
    throw new AppError(
      'هذه الميزة غير متاحة في باقتك الحالية أو نشاط منشأتك. يرجى مراجعة إدارة المنظومة.',
      'FEATURE_NOT_IN_PLAN',
      403,
    );
  }
}

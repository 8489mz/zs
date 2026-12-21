import { UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Kysely } from 'kysely';
import type { Database } from '../../../database/database.types';
import { isDesktopRuntimeMode } from '../../../config/app-mode';
import { isPlatformTenantId } from '../utils/tenant-boundary';
import type { AuthCacheService } from './auth-cache.service';

function toNonEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Tenant login gate extracted from SessionService (file-size split):
 * platform/desktop tenants pass, cached verdicts short-circuit, and a
 * missing/unknown/suspended/expired tenant or lapsed subscription is
 * refused fail-closed. Behaviour is identical to the former private
 * SessionService method of the same name.
 */
export async function assertTenantLoginAllowed(
  db: Kysely<Database>,
  authCache: AuthCacheService,
  configService: ConfigService,
  tenantId: string,
): Promise<void> {
  const normalizedTenantId = toNonEmpty(tenantId);
  if (!normalizedTenantId) return;

  if (
    isPlatformTenantId(normalizedTenantId) ||
    isDesktopRuntimeMode(configService.get<string>('APP_MODE') || process.env.APP_MODE)
  ) {
    authCache.setTenantAllowed(normalizedTenantId, true);
    return;
  }

  // 1. Fast Cache Check: If tenant was recently verified as allowed, skip all DB queries!
  const cachedAllowed = authCache.isTenantAllowed(normalizedTenantId);
  if (cachedAllowed === true) return;
  if (cachedAllowed === false) throw new UnauthorizedException('تم إيقاف أو انتهاء اشتراك هذه النسخة.');

  const tenant = await db
    .selectFrom('tenants')
    .select(['id', 'slug', 'status', 'trial_ends_at'])
    .where('id', '=', normalizedTenantId)
    .executeTakeFirst();
  if (!tenant) {
    // Prompt1 C6: a session/login naming a tenant that does not exist is
    // refused fail-closed (desktop/platform exemptions returned above).
    authCache.setTenantAllowed(normalizedTenantId, false);
    throw new UnauthorizedException('هذه النسخة غير موجودة. تواصل مع الدعم.');
  }
  if (
    tenant.status !== 'active' &&
    tenant.status !== 'trial' &&
    tenant.status !== 'suspended' &&
    tenant.status !== 'expired'
  ) {
    authCache.setTenantAllowed(normalizedTenantId, false);
    throw new UnauthorizedException('حالة هذه النسخة غير معروفة ولا تسمح بالدخول. تواصل مع الدعم.');
  }
  if (tenant.status === 'suspended') {
    authCache.setTenantAllowed(normalizedTenantId, false);
    throw new UnauthorizedException('تم إيقاف هذه النسخة. تواصل مع الدعم لتفعيلها.');
  }
  if (tenant.status === 'expired') {
    authCache.setTenantAllowed(normalizedTenantId, false);
    throw new UnauthorizedException('انتهى اشتراك هذه النسخة. تواصل معنا لتفعيل الاشتراك.');
  }

  const now = new Date();
  if (tenant.status === 'trial' && tenant.trial_ends_at <= now) {
    await db
      .updateTable('tenants')
      .set({ status: 'expired', updated_at: now.toISOString() })
      .where('id', '=', tenant.id)
      .execute();
    authCache.setTenantAllowed(normalizedTenantId, false);
    throw new UnauthorizedException('انتهت الفترة التجريبية لهذه النسخة. تواصل معنا لتفعيل الاشتراك.');
  }

  if (tenant.status === 'active') {
    const subscription = await db
      .selectFrom('tenant_subscriptions')
      .selectAll()
      .where('tenant_id', '=', tenant.id)
      .where('status', 'in', ['active', 'past_due'])
      .orderBy('created_at', 'desc')
      .executeTakeFirst();

    if (!subscription) {
      await db
        .updateTable('tenants')
        .set({ status: 'expired', updated_at: now.toISOString() })
        .where('id', '=', tenant.id)
        .execute();
      authCache.setTenantAllowed(normalizedTenantId, false);
      throw new UnauthorizedException('لا يوجد اشتراك فعال لهذه النسخة. تواصل معنا لتفعيل الاشتراك.');
    }

    if (subscription.ends_at <= now) {
      const graceEndsAt = subscription.grace_ends_at ? new Date(subscription.grace_ends_at) : subscription.ends_at;
      if (graceEndsAt <= now) {
        await db.transaction().execute(async (trx) => {
          await trx
            .updateTable('tenant_subscriptions')
            .set({ status: 'expired', updated_at: now.toISOString() })
            .where('id', '=', subscription.id)
            .where('tenant_id', '=', tenant.id)
            .execute();
          await trx
            .updateTable('tenants')
            .set({ status: 'expired', updated_at: now.toISOString() })
            .where('id', '=', tenant.id)
            .execute();
        });
        authCache.setTenantAllowed(normalizedTenantId, false);
        throw new UnauthorizedException('انتهى اشتراك هذه النسخة وانتهت فترة السماح. تواصل معنا لتفعيل الاشتراك.');
      } else if (subscription.status === 'active') {
        await db
          .updateTable('tenant_subscriptions')
          .set({ status: 'past_due', updated_at: now.toISOString() })
          .where('id', '=', subscription.id)
          .where('tenant_id', '=', tenant.id)
          .execute();
      }
    }
  }

  // Cache success: tenant is verified and active!
  authCache.setTenantAllowed(normalizedTenantId, true);
}

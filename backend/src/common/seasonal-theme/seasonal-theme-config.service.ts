import { BadRequestException, ForbiddenException, Inject, Injectable, Optional } from '@nestjs/common';
import type { Kysely } from '../../database/kysely';
import type { Database } from '../../database/database.types';
import { KYSELY_DB } from '../../database/database.constants';
import type { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { getPlatformTenantIds, isPlatformTenantId } from '../../core/auth/utils/tenant-boundary';
import { runWithTenantScope } from '../../core/tenant/tenant-scope.storage';
import { AuditService } from '../../core/audit/audit.service';
import {
  createEmptySeasonalThemeConfig,
  normalizeRemoteSeasonalThemeValue,
  normalizeSeasonalDateString,
  parseStoredSeasonalThemeConfig,
  sanitizeSeasonalGreeting,
  SEASONAL_THEME_SETTING_KEY,
  toPublicSeasonalThemeResponse,
  type PublicSeasonalThemeResponse,
  type StoredSeasonalThemeConfig,
} from './seasonal-theme.types';

export interface UpdateSeasonalThemeInput {
  activeTheme: string;
  startsAt?: string;
  endsAt?: string;
  customGreetingAr?: string;
  customGreetingEn?: string;
}

const PUBLIC_CACHE_TTL_MS = 60_000;

@Injectable()
export class SeasonalThemeConfigService {
  private cachedPublic: { data: PublicSeasonalThemeResponse; expiresAt: number } | null = null;

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    @Optional() private readonly audit?: AuditService,
  ) {}

  invalidateCache(): void {
    this.cachedPublic = null;
  }

  private assertPlatformSuperAdmin(auth: AuthContext): { tenantId: string; accountId: string } {
    if (!auth || auth.role !== 'super_admin' || !isPlatformTenantId(auth.tenantId)) {
      throw new ForbiddenException('Only SaaS Platform Super Admin can manage seasonal theme configuration');
    }
    const tenantId = String(auth.tenantId || '').trim();
    const accountId = String(auth.accountId || tenantId).trim() || tenantId;
    return { tenantId, accountId };
  }

  private async readSettingForTenant(tenantId: string): Promise<StoredSeasonalThemeConfig | null> {
    const row = await this.db
      .selectFrom('settings')
      .select(['value'])
      .where('tenant_id', '=', tenantId)
      .where('key', '=', SEASONAL_THEME_SETTING_KEY)
      .executeTakeFirst();
    if (!row) return null;
    return parseStoredSeasonalThemeConfig(row.value);
  }

  /**
   * Public cached read for SaaS login/app shell & Electron background sync.
   * Respects TenantGuard in assert mode strictly by entering each platform
   * tenant scope and filtering `settings.tenant_id = candidate` explicitly
   * (zero TenantGuard bypasses, zero non-platform tenant access).
   */
  async getPublicConfig(): Promise<PublicSeasonalThemeResponse> {
    const now = Date.now();
    if (this.cachedPublic && this.cachedPublic.expiresAt > now) {
      return this.cachedPublic.data;
    }

    const candidates = getPlatformTenantIds();
    let stored: StoredSeasonalThemeConfig | null = null;

    for (const candidateTenantId of candidates) {
      stored = await runWithTenantScope({ tenantId: candidateTenantId, accountId: candidateTenantId }, () =>
        this.readSettingForTenant(candidateTenantId),
      );
      if (stored) break;
    }

    const response = toPublicSeasonalThemeResponse(stored ?? createEmptySeasonalThemeConfig());
    this.cachedPublic = {
      data: response,
      expiresAt: now + PUBLIC_CACHE_TTL_MS,
    };
    return response;
  }

  async getAdminConfig(auth: AuthContext): Promise<PublicSeasonalThemeResponse> {
    const { tenantId } = this.assertPlatformSuperAdmin(auth);
    const stored = await runWithTenantScope({ tenantId, accountId: tenantId }, () =>
      this.readSettingForTenant(tenantId),
    );
    return toPublicSeasonalThemeResponse(stored ?? createEmptySeasonalThemeConfig());
  }

  async updateAdminConfig(input: UpdateSeasonalThemeInput, auth: AuthContext): Promise<PublicSeasonalThemeResponse> {
    const { tenantId, accountId } = this.assertPlatformSuperAdmin(auth);

    const activeTheme = normalizeRemoteSeasonalThemeValue(input.activeTheme);
    const rawStarts = typeof input.startsAt === 'string' ? input.startsAt.trim() : '';
    const rawEnds = typeof input.endsAt === 'string' ? input.endsAt.trim() : '';
    const startsAt = rawStarts ? normalizeSeasonalDateString(rawStarts) : null;
    const endsAt = rawEnds ? normalizeSeasonalDateString(rawEnds) : null;

    if (rawStarts && !startsAt) {
      throw new BadRequestException('Invalid startsAt date format');
    }
    if (rawEnds && !endsAt) {
      throw new BadRequestException('Invalid endsAt date format');
    }
    if (startsAt && endsAt) {
      const startMs = Date.parse(startsAt.length === 10 ? `${startsAt}T00:00:00.000Z` : startsAt);
      const endMs = Date.parse(endsAt.length === 10 ? `${endsAt}T23:59:59.999Z` : endsAt);
      if (startMs > endMs) {
        throw new BadRequestException('startsAt must be before or equal to endsAt');
      }
    }

    const nextConfig: StoredSeasonalThemeConfig = {
      activeTheme,
      startsAt: activeTheme === 'none' ? null : startsAt,
      endsAt: activeTheme === 'none' ? null : endsAt,
      customGreetingAr: activeTheme === 'none' ? null : sanitizeSeasonalGreeting(input.customGreetingAr),
      customGreetingEn: activeTheme === 'none' ? null : sanitizeSeasonalGreeting(input.customGreetingEn),
      updatedAt: new Date().toISOString(),
      updatedBy: auth.userId ?? null,
    };

    const serialized = JSON.stringify(nextConfig);
    await runWithTenantScope({ tenantId, accountId }, async () => {
      await this.db
        .insertInto('settings')
        .values({
          tenant_id: tenantId,
          account_id: accountId,
          key: SEASONAL_THEME_SETTING_KEY,
          value: serialized,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'key']).doUpdateSet({
            value: serialized,
          }),
        )
        .execute();
    });

    this.invalidateCache();

    if (this.audit) {
      await runWithTenantScope({ tenantId, accountId }, () =>
        this.audit!.log(
          'PLATFORM_SEASONAL_THEME_UPDATED',
          `activeTheme=${nextConfig.activeTheme}; startsAt=${nextConfig.startsAt || 'none'}; endsAt=${nextConfig.endsAt || 'none'}`,
          { userId: auth.userId ?? null, tenantId, accountId },
        ),
      ).catch(() => undefined);
    }

    const publicResponse = toPublicSeasonalThemeResponse(nextConfig);
    this.cachedPublic = {
      data: publicResponse,
      expiresAt: Date.now() + PUBLIC_CACHE_TTL_MS,
    };
    return publicResponse;
  }
}

/*
 * Seasonal Theme Remote Config & TenantGuard Assert-Mode Spec
 *
 * Proves against a real PGlite database wired with TenantGuardKyselyPlugin('assert'):
 *  1. Public GET /api/public/seasonal-theme (run OUTSIDE any session tenant scope)
 *     triggers ZERO TenantGuard violations and returns clean default/published config.
 *  2. Platform Super Admin (zs) can read and publish seasonal theme configuration
 *     with zero TenantGuard violations and immediate cache invalidation.
 *  3. Non-platform tenants and non-super_admin users are strictly rejected (403).
 *  4. Invalid date ranges (startsAt > endsAt) or malformed dates are rejected (400).
 *  5. DTO class validation accepts valid payloads and rejects unknown themes.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import type { Database } from '../../src/database/database.types';
import { TenantGuardKyselyPlugin } from '../../src/database/tenant-guard-kysely.plugin';
import { SeasonalThemeConfigService } from '../../src/common/seasonal-theme/seasonal-theme-config.service';
import { UpdateSeasonalThemeDto } from '../../src/modules/saas-admin/dto/seasonal-theme.dto';
import { AuditService } from '../../src/core/audit/audit.service';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

async function main(): Promise<void> {
  const prevAppMode = process.env.APP_MODE;
  const prevPlatform = process.env.PLATFORM_TENANT_ID;
  process.env.APP_MODE = 'CLOUD_SAAS';
  process.env.PLATFORM_TENANT_ID = 'zs';

  const pg = await freshPGlite();
  const violations: string[] = [];

  class RecordingAssertPlugin extends TenantGuardKyselyPlugin {
    override transformQuery(args: any): any {
      try {
        return super.transformQuery(args);
      } catch (err) {
        violations.push(String((err as Error).message));
        throw err;
      }
    }
  }

  const setupDb = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await sql`
    CREATE TABLE IF NOT EXISTS settings (
      tenant_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (tenant_id, key)
    )
  `.execute(setupDb);
  await sql`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id SERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      action TEXT NOT NULL,
      event_code TEXT,
      idempotency_key TEXT,
      details TEXT NOT NULL,
      target_tenant_id TEXT,
      created_by INTEGER,
      impersonated_by INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `.execute(setupDb);

  const guardedDb = new Kysely<Database>({
    dialect: new PGliteDialect(pg),
    plugins: [new RecordingAssertPlugin('assert')],
  });

  const audit = new AuditService(guardedDb);
  const service = new SeasonalThemeConfigService(guardedDb, audit);

  const superAdminAuth: AuthContext = {
    userId: 1,
    username: 'zs',
    role: 'super_admin',
    tenantId: 'zs',
    accountId: 'zs',
    sessionId: 'sess-zs',
    permissions: ['*'],
  };

  const regularTenantAdminAuth: AuthContext = {
    userId: 2,
    username: 'shop-owner',
    role: 'admin',
    tenantId: 'tenant-shop-1',
    accountId: 'tenant-shop-1',
    sessionId: 'sess-shop',
    permissions: ['*'],
  };

  const forgedSuperAdminInTenantAuth: AuthContext = {
    ...regularTenantAdminAuth,
    role: 'super_admin',
  };

  try {
    // 1. Public read BEFORE any config is stored (no session scope!) -> passes TenantGuard assert
    const initialPublic = await service.getPublicConfig();
    assert.equal(initialPublic.activeTheme, 'none');
    assert.equal(initialPublic.startsAt, null);
    assert.equal(initialPublic.endsAt, null);
    assert.deepEqual(violations, [], 'Public read must trigger ZERO TenantGuard violations');

    // 2. Non-platform admin & non-platform forged super_admin are strictly blocked
    await assert.rejects(() => service.getAdminConfig(regularTenantAdminAuth), ForbiddenException);
    await assert.rejects(
      () => service.updateAdminConfig({ activeTheme: 'ramadan' }, regularTenantAdminAuth),
      ForbiddenException,
    );
    await assert.rejects(
      () => service.updateAdminConfig({ activeTheme: 'ramadan' }, forgedSuperAdminInTenantAuth),
      ForbiddenException,
    );

    // 3. Invalid date range / invalid date format rejected with 400
    await assert.rejects(
      () =>
        service.updateAdminConfig(
          { activeTheme: 'ramadan', startsAt: '2026-04-01', endsAt: '2026-03-01' },
          superAdminAuth,
        ),
      BadRequestException,
    );
    await assert.rejects(
      () => service.updateAdminConfig({ activeTheme: 'ramadan', startsAt: 'not-a-date' }, superAdminAuth),
      BadRequestException,
    );

    // 4. Super Admin publishes Ramadan config -> zero TenantGuard violations + immediate cache update
    const saved = await service.updateAdminConfig(
      {
        activeTheme: 'ramadan',
        startsAt: '2026-02-18',
        endsAt: '2026-03-19',
        customGreetingAr: 'رمضان كريم — تقبّل الله طاعاتكم',
        customGreetingEn: 'Ramadan Kareem',
      },
      superAdminAuth,
    );
    assert.equal(saved.activeTheme, 'ramadan');
    assert.equal(saved.startsAt, '2026-02-18');
    assert.equal(saved.endsAt, '2026-03-19');
    assert.equal(saved.customGreetingAr, 'رمضان كريم — تقبّل الله طاعاتكم');
    assert.ok(saved.updatedAt, 'updatedAt must be stamped');

    // Immediate public read hits refreshed cache and returns published config
    const livePublic = await service.getPublicConfig();
    assert.equal(livePublic.activeTheme, 'ramadan');
    assert.equal(livePublic.customGreetingAr, 'رمضان كريم — تقبّل الله طاعاتكم');

    // Fresh DB read (bypassing memory cache) also passes TenantGuard assert
    service.invalidateCache();
    const freshPublic = await service.getPublicConfig();
    assert.equal(freshPublic.activeTheme, 'ramadan');
    assert.deepEqual(violations, [], 'All reads/writes must produce ZERO TenantGuard violations');

    // 5. DTO class validation checks
    const validDto = plainToInstance(UpdateSeasonalThemeDto, {
      activeTheme: 'new_year',
      startsAt: '2026-12-25',
      endsAt: '2027-01-05',
      customGreetingAr: 'عام جديد سعيد',
    });
    assert.equal((await validate(validDto)).length, 0, 'Valid DTO must pass validation');

    const invalidDto = plainToInstance(UpdateSeasonalThemeDto, {
      activeTheme: 'christmas',
    });
    assert.ok((await validate(invalidDto)).length > 0, 'Disallowed theme must fail DTO validation');

    console.log('seasonal-theme-tenant-guard.spec: ok');
  } finally {
    await guardedDb.destroy();
    await setupDb.destroy();
    await pg.close();
    if (prevAppMode === undefined) delete process.env.APP_MODE;
    else process.env.APP_MODE = prevAppMode;
    if (prevPlatform === undefined) delete process.env.PLATFORM_TENANT_ID;
    else process.env.PLATFORM_TENANT_ID = prevPlatform;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { BadRequestException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { type Kysely, sql } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { AuditService } from '../../../core/audit/audit.service';
import type { AuthCacheService } from '../../../core/auth/services/auth-cache.service';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { isPlatformTenantId } from '../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../common/errors/app-error';
import type { AccountingIntegrityPort } from '../../../common/utils/accounting-integrity.port';
import { resolveTenantPackage } from '../../../core/tenant-transfer/backup-bundle';
import {
  importTenantPackage,
  previewTenantPackage,
  TenantPackageError,
  type PackageManifest,
  type PreviewReport,
  type TransferStrategy,
} from '../../../core/tenant-transfer/tenant-package';
import { writeTenantSnapshot } from './tenant-snapshot.helper';
import { exportTenantPackage } from '../../../core/tenant-transfer/tenant-package';
import type {
  SaasImportExistingTenantPackageDto,
  SaasImportNewTenantPackageDto,
  SaasPreviewPackageDto,
} from '../dto/saas-admin-transfer.dto';

const TENANT_IMPORT_CONFIRMATION = 'IMPORT TENANT';
const RESERVED_SLUGS = new Set(['zs', 'default', 'dev-tenant', 'platform', 'admin', 'root', 'system']);

const ERROR_MESSAGES: Record<string, string> = {
  PACKAGE_INVALID: 'الملف ليس حزمة بيانات صالحة أو أنه تالف.',
  PACKAGE_CORRUPT: 'الحزمة تالفة أو تم العبث بمحتواها (فشل فحص SHA-256).',
  PACKAGE_INCOMPLETE: 'الحزمة غير مكتملة أو ينقصها جزء من جداول البيانات.',
  PACKAGE_INVALID_MIGRATION: 'الحزمة لا تحتوي على معلومات إصدار قاعدة البيانات (migration).',
  PACKAGE_NEWER_THAN_APP: 'الحزمة مأخوذة من إصدار أحدث من هذا الخادم.',
  SCHEMA_DRIFT_INCOMPATIBLE: 'هيكل قاعدة البيانات يتطلب أعمدة إلزامية غير موجودة في الحزمة.',
  TENANT_MISMATCH: 'ممنوع الاستيراد فوق منشأة المنصة المركزية أو منشأة غير مسموح بها.',
  TARGET_TENANT_MISSING: 'المنشأة المستهدفة غير موجودة.',
  TABLE_MISSING: 'الحزمة تحتوي جداول غير معروفة في هذا الإصدار.',
  ID_CONFLICT: 'تعارض في أرقام السجلات أثناء الاستيراد.',
  SENSITIVE_UNIQUE_CONFLICT: 'تعارض في معرف جهاز ضريبي (ZATCA) أو جهاز بصمة مستخدم بالفعل لدى منشأة أخرى.',
  UNREGISTERED_POLYMORPHIC_TYPE: 'تم إيقاف الاستيراد: الحزمة تحتوي مرجعاً غير مسجل لإعادة الربط.',
  ORPHANED_REFERENCES: 'تم إلغاء الاستيراد بالكامل: وجود مراجع يتيمة في الحزمة.',
  TAMPER_CHAIN_INVALID: 'تم إلغاء الاستيراد: فشل التحقق من سلسلة التدقيق الجنائي (Tamper Audit).',
  INTEGRITY_CHECK_FAILED: 'تم إلغاء الاستيراد بالكامل: فشل فحص السلامة المحاسبية التلقائي (0 drifts required).',
  OFFLINE_BLOCKS_EXHAUSTED: 'تعذر تجهيز نطاق الأرقام الأوفلاين.',
  OFFLINE_BLOCK_OVERFLOW: 'تم استنفاد نطاق الأرقام الأوفلاين.',
  BACKUP_PASSPHRASE: 'كلمة سر فك تشفير الحزمة غير صحيحة أو مطلوبة.',
};

export interface SaasAdminTransferBoundDeps {
  assertPlatformAccess: (auth: AuthContext) => void;
  assertNotPlatformTenantTarget: (targetTenantId: string) => void;
  invalidateTenantCaches: (tenantId: string) => void;
}

function unwrapPackage(file: Buffer, options: { passphrase?: string; pick?: string }): Buffer {
  try {
    return resolveTenantPackage(file, options).packageBuffer;
  } catch (error: any) {
    if (Array.isArray(error?.bundleTenants)) {
      throw new AppError('الملف يحتوي أكثر من منشأة: اختر المنشأة المطلوبة', 'TENANT_PICK_REQUIRED', 409, {
        tenants: error.bundleTenants.map((t: any) => ({
          tenantId: t.tenantId,
          slug: t.slug,
          businessName: t.businessName,
          rows: t.rows,
        })),
      });
    }
    const message = String(error?.message || '');
    if (/passphrase/i.test(message) || error?.code === 'BACKUP_PASSPHRASE') {
      throw new AppError(
        /Wrong/i.test(message) ? 'كلمة سر النسخة غير صحيحة' : 'النسخة مشفرة: أدخل كلمة سر فك التشفير',
        'BACKUP_PASSPHRASE',
        400,
      );
    }
    throw new AppError('الملف ليس حزمة بيانات (.zsbak) صالحة', 'PACKAGE_INVALID', 400);
  }
}

function rethrowMapped(error: unknown): never {
  if (error instanceof TenantPackageError) {
    throw new AppError(ERROR_MESSAGES[error.code] ?? error.message, `TENANT_${error.code}`, 400, {
      detail: error.message,
      ...(error.details ?? {}),
    });
  }
  throw error;
}

function normalizeSlug(raw: string): string {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned || cleaned.length < 2) {
    throw new BadRequestException('كود المنشأة (slug) يجب أن يتكون من حرفين إنجليزيين أو أرقام على الأقل.');
  }
  if (RESERVED_SLUGS.has(cleaned) || isPlatformTenantId(cleaned)) {
    throw new BadRequestException(`كود المنشأة "${cleaned}" محجوز للنظام ولا يمكن استخدامه.`);
  }
  return cleaned;
}

export class SaasAdminTransfer {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly authCache: AuthCacheService,
    private readonly bound: SaasAdminTransferBoundDeps,
    private readonly accountingIntegrity?: AccountingIntegrityPort,
  ) {}

  async exportTenantPackageForAdmin(
    targetTenantId: string,
    auth: AuthContext,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    this.bound.assertPlatformAccess(auth);
    const cleanId = String(targetTenantId || '').trim();
    this.bound.assertNotPlatformTenantTarget(cleanId);
    const tenant = await this.db
      .selectFrom('tenants')
      .select(['id', 'slug'])
      .where('id', '=', cleanId)
      .executeTakeFirst();
    if (!tenant) throw new NotFoundException('المنشأة المستهدفة غير موجودة.');
    const { buffer } = await exportTenantPackage(this.db as unknown as Kysely<any>, tenant.id, {
      source: 'cloud:saas-admin:export',
      allocateOfflineBlock: false,
    });
    const day = new Date().toISOString().slice(0, 10);
    await this.audit
      .log('تصدير نسخة احتياطية لمشترك', `تم تصدير حزمة ${tenant.slug} (${tenant.id}) بواسطة السوبر أدمن`, auth, {
        targetTenantId: tenant.id,
      })
      .catch(() => undefined);
    return { buffer, fileName: `ZERP-tenant-${tenant.slug}-${day}.zsbak` };
  }

  async previewPackage(
    file: Buffer,
    dto: SaasPreviewPackageDto,
    auth: AuthContext,
  ): Promise<{ ok: true; preview: PreviewReport }> {
    this.bound.assertPlatformAccess(auth);
    const targetTenantId = String(dto.targetTenantId || '').trim() || '__new_tenant_preview__';
    if (targetTenantId !== '__new_tenant_preview__') {
      this.bound.assertNotPlatformTenantTarget(targetTenantId);
    }
    const packageBuffer = unwrapPackage(file, { passphrase: dto.passphrase, pick: dto.pick });
    try {
      const preview = await previewTenantPackage(this.db as unknown as Kysely<any>, packageBuffer, {
        tenantId: targetTenantId,
        mode: 'cloud',
        allowTenantMismatch: true,
        strategy: dto.strategy as TransferStrategy | undefined,
      });
      return { ok: true, preview };
    } catch (error) {
      rethrowMapped(error);
    }
  }

  /**
   * Atomically creates a brand-new Cloud SaaS tenant (and optional active subscription)
   * AND imports an Electron/Desktop `.zsbak` package into it inside ONE PostgreSQL transaction.
   * Any failure (schema drift, sensitive conflict, orphan FK, tamper chain, or accounting drift)
   * rolls back the tenant creation completely so zero orphan tenants are left behind.
   */
  async importNewTenantPackage(
    file: Buffer,
    dto: SaasImportNewTenantPackageDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    this.bound.assertPlatformAccess(auth);
    if (String(dto.confirmation || '').trim() !== TENANT_IMPORT_CONFIRMATION) {
      throw new AppError(
        `اكتب ${TENANT_IMPORT_CONFIRMATION} لتأكيد استيراد وإنشاء المنشأة.`,
        'TENANT_IMPORT_CONFIRMATION_REQUIRED',
        400,
      );
    }

    const slug = normalizeSlug(dto.slug);
    const existingSlug = await this.db
      .selectFrom('tenants')
      .select(['id'])
      .where(sql<boolean>`lower(slug) = lower(${slug})`)
      .executeTakeFirst();
    if (existingSlug) {
      throw new BadRequestException(`كود المنشأة "${slug}" مستخدم بالفعل لدى منشأة أخرى.`);
    }

    const packageBuffer = unwrapPackage(file, { passphrase: dto.passphrase, pick: dto.pick });
    const tenantId = randomUUID();
    const accountId = `${tenantId}:main`;
    const status: 'trial' | 'active' = dto.status === 'active' ? 'active' : 'trial';
    const trialDays = Math.max(1, Math.min(365, Number(dto.trialDays || 14)));
    const durationMonths = Math.max(1, Math.min(60, Number(dto.durationMonths || 12)));

    let createdTenantSummary: Record<string, unknown> = { id: tenantId, slug };

    try {
      const report = await importTenantPackage(this.db as unknown as Kysely<any>, packageBuffer, {
        tenantId,
        accountId,
        mode: 'cloud',
        allowTenantMismatch: true,
        allowTenantPlanUpdate: true,
        applyManifestPlan: dto.applyManifestPlan === true,
        strategy: dto.strategy ?? 'auto',
        accountingIntegrity: this.accountingIntegrity
          ? (trx, tid) => this.accountingIntegrity!.inspectInTransaction(trx, tid)
          : undefined,
        beforeImport: async (trx: Kysely<any>, manifest: PackageManifest) => {
          const now = new Date();
          let resolvedSaasPlan: any = null;
          if (dto.saasPlanId) {
            resolvedSaasPlan = await trx
              .selectFrom('saas_plans')
              .selectAll()
              .where('id', '=', Number(dto.saasPlanId))
              .executeTakeFirst();
            if (!resolvedSaasPlan) {
              throw new NotFoundException('خطة الاشتراك المحددة غير موجودة.');
            }
          } else if (status === 'active') {
            resolvedSaasPlan = await trx.selectFrom('saas_plans').selectAll().orderBy('id', 'asc').executeTakeFirst();
          }

          // INV-CORE4-TRANSFER-PLAN-GATE: a package manifest must
          // never grant itself a plan or extra features. Only the
          // super-admin's explicit applyManifestPlan opt-in (or the
          // plan the super-admin picked in this DTO) counts.
          const applyManifestPlan = dto.applyManifestPlan === true;
          const effectivePlanId =
            String(dto.planId || '').trim() ||
            String(resolvedSaasPlan?.feature_plan_id || '').trim() ||
            (applyManifestPlan ? String(manifest.tenant.planId || '').trim() : '') ||
            'plan_pro';
          const effectiveExtraFeatures = JSON.stringify(applyManifestPlan ? (manifest.tenant.extraFeatures ?? []) : []);
          const businessName = String(dto.businessName || '').trim() || manifest.tenant.businessName || slug;
          const ownerName = String(dto.ownerName || '').trim() || manifest.tenant.ownerName || businessName;
          const ownerPhone = String(dto.ownerPhone || '').trim() || manifest.tenant.ownerPhone || '';
          const ownerEmail = String(dto.ownerEmail || '').trim() || manifest.tenant.ownerEmail || null;
          const activityType = manifest.tenant.activityType || 'supermarket';
          const countryCode = manifest.tenant.countryCode || 'EG';

          const trialEndsAt = new Date(now.getTime() + trialDays * 24 * 60 * 60 * 1000);
          const subEndsAt = new Date(now);
          subEndsAt.setMonth(subEndsAt.getMonth() + durationMonths);

          await sql`
            insert into tenants (
              id, slug, business_name, owner_name, owner_phone, owner_email,
              activity_type, plan_id, extra_features, country_code,
              status, trial_starts_at, trial_ends_at, activated_at, created_at, updated_at
            ) values (
              ${tenantId}, ${slug}, ${businessName}, ${ownerName}, ${ownerPhone}, ${ownerEmail},
              ${activityType}, ${effectivePlanId}, ${effectiveExtraFeatures}::jsonb, ${countryCode},
              ${status}, ${now}, ${status === 'active' ? subEndsAt : trialEndsAt},
              ${status === 'active' ? now : null}, ${now}, ${now}
            )
          `.execute(trx);

          if (status === 'active' && resolvedSaasPlan) {
            const graceEndsAt = new Date(subEndsAt.getTime() + 7 * 24 * 60 * 60 * 1000);
            await trx
              .insertInto('tenant_subscriptions')
              .values({
                tenant_id: tenantId,
                plan_id: resolvedSaasPlan.id,
                status: 'active',
                starts_at: now,
                ends_at: subEndsAt,
                grace_ends_at: graceEndsAt,
                auto_renew: false,
                created_at: now,
                updated_at: now,
              } as any)
              .execute();
          }

          createdTenantSummary = {
            id: tenantId,
            slug,
            businessName,
            status,
            planId: effectivePlanId,
            activityType,
          };
        },
      });

      this.authCache.invalidateTenant(tenantId);
      this.bound.invalidateTenantCaches(tenantId);
      await this.audit
        .log(
          'ترقية واستيراد منشأة جديدة (.zsbak)',
          `تم إنشاء المنشأة ${slug} (${tenantId}) واستيراد ${report.rows} سجل (استراتيجية: ${report.strategyUsed}) بـ 0 انحرافات محاسبية`,
          auth,
          { targetTenantId: tenantId },
        )
        .catch(() => undefined);

      return { ok: true, tenant: createdTenantSummary, report };
    } catch (error) {
      rethrowMapped(error);
    }
  }

  async importIntoExistingTenantPackage(
    targetTenantId: string,
    file: Buffer,
    dto: SaasImportExistingTenantPackageDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    this.bound.assertPlatformAccess(auth);
    const cleanId = String(targetTenantId || '').trim();
    this.bound.assertNotPlatformTenantTarget(cleanId);

    if (String(dto.confirmation || '').trim() !== TENANT_IMPORT_CONFIRMATION) {
      throw new AppError(
        `اكتب ${TENANT_IMPORT_CONFIRMATION} لتأكيد استبدال بيانات المنشأة.`,
        'TENANT_IMPORT_CONFIRMATION_REQUIRED',
        400,
      );
    }

    const tenant = await this.db
      .selectFrom('tenants')
      .select(['id', 'slug', 'business_name'])
      .where('id', '=', cleanId)
      .executeTakeFirst();
    if (!tenant) throw new NotFoundException('المنشأة المستهدفة غير موجودة.');

    const packageBuffer = unwrapPackage(file, { passphrase: dto.passphrase, pick: dto.pick });
    const snapshot = await writeTenantSnapshot(this.db, tenant, 'before-import');
    try {
      const report = await importTenantPackage(this.db as unknown as Kysely<any>, packageBuffer, {
        tenantId: tenant.id,
        accountId: `${tenant.id}:main`,
        mode: 'cloud',
        allowTenantMismatch: true,
        allowTenantPlanUpdate: true,
        applyManifestPlan: dto.applyManifestPlan === true,
        strategy: dto.strategy ?? 'auto',
        accountingIntegrity: this.accountingIntegrity
          ? (trx, tid) => this.accountingIntegrity!.inspectInTransaction(trx, tid)
          : undefined,
      });

      this.authCache.invalidateTenant(tenant.id);
      this.bound.invalidateTenantCaches(tenant.id);
      await this.audit
        .log(
          'استيراد حزمة بيانات لمنشأة قائمة (.zsbak)',
          `تم استيراد ${report.rows} سجل للمنشأة ${tenant.slug} (${tenant.id}) بواسطة السوبر أدمن (استراتيجية: ${report.strategyUsed})؛ لقطة قبل الاستيراد: ${snapshot.fileName}`,
          auth,
          { targetTenantId: tenant.id },
        )
        .catch(() => undefined);

      return { ok: true, tenantId: tenant.id, report, snapshotFile: snapshot.fileName };
    } catch (error) {
      rethrowMapped(error);
    }
  }
}

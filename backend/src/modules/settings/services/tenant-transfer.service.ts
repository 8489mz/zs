import { ForbiddenException, Inject, Injectable, Optional } from '@nestjs/common';
import * as os from 'os';
import { Kysely, sql } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AuditService } from '../../../core/audit/audit.service';
import { AuthCacheService } from '../../../core/auth/services/auth-cache.service';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../common/errors/app-error';
import { AccountingIntegrityPort } from '../../../common/utils/accounting-integrity.port';
import { resolveBusinessDateKey } from '../../accounting/engines/accounting-date.engine';
import { resolveTenantPackage } from '../../../core/tenant-transfer/backup-bundle';
import {
  exportTenantPackage,
  importTenantPackage,
  previewTenantPackage,
  TenantPackageError,
  type PreviewReport,
  type TransferStrategy,
} from '../../../core/tenant-transfer/tenant-package';
import { SettingsService } from '../settings.service';
import { isDesktopRuntimeMode } from '../../../config/app-mode';
import { isProtectedTenantDataTarget } from '../../../core/tenant-transfer/protected-tenant-target';
export {
  ExportTenantPackageDto as ExportPkgDto,
  PreviewTenantPackageDto as PreviewPkgDto,
} from '../dto/tenant-transfer.dto';

export const TENANT_IMPORT_CONFIRMATION = 'IMPORT TENANT';

export const PACKAGE_ERROR_MESSAGES: Record<string, string> = {
  PACKAGE_INVALID: 'الملف ليس حزمة بيانات صالحة أو أنه تالف.',
  PACKAGE_CORRUPT: 'الحزمة تالفة أو تم العبث بمحتواها (فشل التحقق من التوقيع الرقمي SHA-256).',
  PACKAGE_INCOMPLETE: 'الحزمة غير مكتملة أو ينقصها جزء من جداول البيانات.',
  PACKAGE_INVALID_MIGRATION: 'الحزمة لا تحتوي على معلومات إصدار قاعدة البيانات (migration).',
  PACKAGE_NEWER_THAN_APP: 'الحزمة مأخوذة من إصدار أحدث من هذا البرنامج. حدّث البرنامج أولاً ثم أعد المحاولة.',
  SCHEMA_DRIFT_INCOMPATIBLE:
    'هيكل قاعدة البيانات في النسخة المستهدفة يتطلب أعمدة إلزامية غير موجودة في الحزمة. حدّث النسخة المصدر وأعد التصدير.',
  TENANT_MISMATCH: 'هذه الحزمة تخص منشأة أخرى، ولا يمكن استيرادها فوق بيانات هذه المنشأة.',
  TARGET_TENANT_MISSING: 'المنشأة المستهدفة غير موجودة على هذا الخادم.',
  TABLE_MISSING: 'الحزمة تحتوي بيانات لا يعرفها هذا الإصدار. حدّث البرنامج أولاً.',
  ID_CONFLICT: 'أرقام السجلات في الحزمة مستخدمة بالفعل هنا لبيانات أخرى، فلم يُستورد شيء.',
  SENSITIVE_UNIQUE_CONFLICT:
    'يوجد تعارض في معرف جهاز ضريبي (ZATCA) أو جهاز بصمة مستخدم بالفعل في منشأة أخرى على الخادم.',
  UNREGISTERED_POLYMORPHIC_TYPE:
    'تم إيقاف الاستيراد حفاظاً على سلامة البيانات: الحزمة تحتوي مرجعاً غير معرّف لإعادة الربط.',
  ORPHANED_REFERENCES: 'تم إلغاء الاستيراد ولم يتغير شيء: الحزمة فيها سجلات مرتبطة ببيانات غير موجودة.',
  TAMPER_CHAIN_INVALID: 'تم إلغاء الاستيراد: تعذر التحقق من سلامة سلسلة التدقيق الجنائي (Tamper Audit).',
  INTEGRITY_CHECK_FAILED:
    'تم إلغاء الاستيراد بالكامل: فشل فحص السلامة المحاسبية التلقائي (تم اكتشاف انحرافات محاسبية).',
  OFFLINE_BLOCKS_EXHAUSTED: 'تعذر تجهيز نطاق أرقام العمل بدون إنترنت لهذه المنشأة.',
  OFFLINE_BLOCK_OVERFLOW: 'تم استنفاد نطاق الأرقام المخصص للعمل بدون إنترنت لهذه المنشأة.',
  BACKUP_PASSPHRASE: 'كلمة سر فك تشفير الحزمة غير صحيحة أو مطلوبة.',
};

export function unwrapTenantPackageFile(file: Buffer, options: { passphrase?: string; pick?: string }): Buffer {
  try {
    return resolveTenantPackage(file, { passphrase: options.passphrase, pick: options.pick }).packageBuffer;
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
        /Wrong/i.test(message) ? 'كلمة سر النسخة غير صحيحة' : 'النسخة مشفرة: أدخل كلمة سر النسخ الاحتياطي',
        'BACKUP_PASSPHRASE',
        400,
      );
    }
    throw new AppError('الملف ليس نسخة احتياطية أو حزمة بيانات صالحة', 'PACKAGE_INVALID', 400);
  }
}

export function mapPackageError(error: unknown): never {
  if (error instanceof TenantPackageError) {
    throw new AppError(PACKAGE_ERROR_MESSAGES[error.code] ?? error.message, `TENANT_${error.code}`, 400, {
      detail: error.message,
      ...(error.details ?? {}),
    });
  }
  throw error;
}

// Moves the signed-in tenant between the cloud and a desktop install (src/core/tenant-transfer).
// Export: a .zsbak of this tenant (optionally AES-256-GCM encrypted).
// Preview: read-only dry-run validating checksums, schema compatibility, strategy, and sensitive conflicts.
// Import: replaces this tenant atomically inside one transaction with post-import 0-drifts accounting verification.
@Injectable()
export class TenantTransferService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly authCache: AuthCacheService,
    private readonly settings: SettingsService,
    @Optional() private readonly accountingIntegrity?: AccountingIntegrityPort,
  ) {}

  isDesktop(): boolean {
    return isDesktopRuntimeMode(process.env.APP_MODE);
  }

  private assertCanTransfer(auth?: AuthContext | null): asserts auth is AuthContext {
    if (!auth) throw new ForbiddenException('Authentication required');
    if (!(auth.role === 'super_admin' || auth.permissions.includes('canManageBackups'))) {
      throw new ForbiddenException('نقل البيانات يتطلب صلاحية النسخ الاحتياطي والاسترداد');
    }
    requireTenantScope(auth);
  }

  async exportForActor(
    auth: AuthContext,
    options?: { passphrase?: string },
  ): Promise<{ buffer: Buffer; fileName: string; encrypted: boolean }> {
    this.assertCanTransfer(auth);
    const scope = requireTenantScope(auth);
    const desktop = this.isDesktop();
    const passphrase =
      typeof options?.passphrase === 'string' && options.passphrase.trim() ? options.passphrase.trim() : undefined;
    const { buffer, manifest } = await exportTenantPackage(this.db as unknown as Kysely<any>, scope.tenantId, {
      source: `${desktop ? 'desktop' : 'cloud'}:${os.hostname()}`,
      // only the cloud hands out offline id blocks; a desktop carries the block it received
      allocateOfflineBlock: !desktop,
      passphrase,
    });
    await this.audit
      .log(
        'تصدير حزمة بيانات المنشأة',
        `تم تصدير حزمة بيانات المنشأة${passphrase ? ' (مشفرة AES-256-GCM)' : ''} بواسطة ${auth.username}`,
        auth,
      )
      .catch(() => undefined);
    const day = await resolveBusinessDateKey(this.db, scope.tenantId, new Date());
    const slug = (manifest.origin?.slug || manifest.tenant.slug || 'tenant').replace(/[^A-Za-z0-9_-]+/g, '-');
    return { buffer, fileName: `ZERP-tenant-${slug}-${day}.zsbak`, encrypted: Boolean(passphrase) };
  }

  async previewForActor(
    auth: AuthContext,
    file: Buffer,
    options: { passphrase?: string; pick?: string; strategy?: TransferStrategy },
  ): Promise<PreviewReport> {
    this.assertCanTransfer(auth);
    const scope = requireTenantScope(auth);
    if (isProtectedTenantDataTarget(scope.tenantId)) {
      throw new ForbiddenException(
        'ممنوع منعاً باتاً استيراد حزم بيانات فوق منشأة المنصة المركزية السحابية (zs). المنصة مخصصة لإدارة المشتركين فقط.',
      );
    }

    const packageBuffer = unwrapTenantPackageFile(file, options);
    try {
      return await previewTenantPackage(this.db as unknown as Kysely<any>, packageBuffer, {
        tenantId: scope.tenantId,
        mode: this.isDesktop() ? 'desktop' : 'cloud',
        allowTenantMismatch: false,
        strategy: options.strategy,
      });
    } catch (error) {
      mapPackageError(error);
    }
  }

  async importForActor(
    auth: AuthContext,
    file: Buffer,
    options: { confirmation?: string; passphrase?: string; pick?: string; strategy?: TransferStrategy },
  ): Promise<Record<string, unknown>> {
    this.assertCanTransfer(auth);
    const scope = requireTenantScope(auth);
    if (isProtectedTenantDataTarget(scope.tenantId)) {
      throw new ForbiddenException(
        'ممنوع منعاً باتاً استيراد حزم بيانات فوق منشأة المنصة المركزية السحابية (zs). المنصة مخصصة لإدارة المشتركين فقط.',
      );
    }

    if (String(options.confirmation || '').trim() !== TENANT_IMPORT_CONFIRMATION) {
      throw new AppError(
        `اكتب ${TENANT_IMPORT_CONFIRMATION} لتأكيد استبدال كل بيانات المنشأة`,
        'TENANT_IMPORT_CONFIRMATION_REQUIRED',
        400,
      );
    }

    const packageBuffer = unwrapTenantPackageFile(file, options);
    const desktop = this.isDesktop();

    try {
      const report = await importTenantPackage(this.db as unknown as Kysely<any>, packageBuffer, {
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        mode: desktop ? 'desktop' : 'cloud',
        // Safeguard #1: Cloud tenant self-import MUST NEVER modify tenant plan_id/extra_features/status.
        allowTenantMismatch: false,
        allowTenantPlanUpdate: false,
        strategy: options.strategy ?? 'auto',
        accountingIntegrity: this.accountingIntegrity
          ? (trx, tid) => this.accountingIntegrity!.inspectInTransaction(trx, tid)
          : undefined,
      });
      this.authCache.invalidateTenant(scope.tenantId);
      this.settings.invalidateSettingsCache(scope.tenantId);
      this.settings.invalidateBranchesCache(scope.tenantId);
      this.settings.invalidatePlanFeaturesCache(scope.tenantId);

      // Resolve post-import actor userId cleanly (in case IDs were remapped or owner id changed)
      const resolvedActor = await this.resolvePostImportAuditActor(auth, scope.tenantId);
      await this.audit
        .log(
          'استيراد حزمة بيانات المنشأة',
          `تم استبدال بيانات المنشأة بحزمة ${report.sourceTenant.businessName || report.sourceTenant.slug} (${report.rows} سجل، استراتيجية: ${report.strategyUsed}) بواسطة ${auth.username}`,
          resolvedActor,
        )
        .catch(() => undefined);
      return { ok: true, ...report, loggedOut: true };
    } catch (error) {
      mapPackageError(error);
    }
  }

  private async resolvePostImportAuditActor(auth: AuthContext, tenantId: string): Promise<AuthContext> {
    try {
      const exact = await sql<{ id: number }>`
        select id from users where tenant_id = ${tenantId} and id = ${auth.userId} limit 1
      `.execute(this.db);
      if (exact.rows[0]) return auth;
      const byName = await sql<{ id: number }>`
        select id from users where tenant_id = ${tenantId} and lower(username) = lower(${auth.username}) limit 1
      `.execute(this.db);
      if (byName.rows[0]) return { ...auth, userId: byName.rows[0].id };
      const firstAdmin = await sql<{ id: number }>`
        select id from users where tenant_id = ${tenantId} order by id asc limit 1
      `.execute(this.db);
      if (firstAdmin.rows[0]) return { ...auth, userId: firstAdmin.rows[0].id };
    } catch {
      // fall through
    }
    return { ...auth, userId: 0 };
  }
}

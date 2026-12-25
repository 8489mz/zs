import { type Kysely, type Selectable, sql } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { type AuditService, AUDIT_EVENT_CODES } from '../../../core/audit/audit.service';
import type { AuthCacheService } from '../../../core/auth/services/auth-cache.service';
import { type Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import { createPasswordRecord } from '../../../core/auth/utils/password-hasher';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { orderTablesForTenantDelete, type TableFkEdge } from './tenant-delete-order.helper';
import { writeTenantSnapshot } from './tenant-snapshot.helper';
import { basename } from 'node:path';
import { unlinkTenantPurchaseFiles } from '../../../core/uploads/tenant-purchase-files';
import type {
  ActivateTenantDto,
  ExtendTrialDto,
  ResetOwnerPasswordDto,
  TenantStatusActionDto,
} from '../dto/saas-admin.dto';

type OwnerUserRow = Pick<
  Selectable<Database['users']>,
  | 'id'
  | 'username'
  | 'tenant_id'
  | 'account_id'
  | 'is_active'
  | 'must_change_password'
  | 'failed_login_count'
  | 'locked_until'
>;

export interface SaasAdminLifecycleBoundDeps {
  assertPlatformAccess: (auth: AuthContext) => void;
  getTenantForMutation: (id: string) => Promise<Selectable<Database['tenants']>>;
  assertNotPlatformTenantTarget: (targetTenantId: string) => void;
  normalizeOptional: (value: unknown) => string | null;
  addDays: (date: Date, days: number) => Date;
  getOwnerUserForTenant: (tenantId: string) => Promise<OwnerUserRow>;
  generateStrongTemporaryPassword: () => string;
  assertSuperAdminPassword: (password: string, auth: AuthContext) => Promise<void>;
  /**
   * INV-CORE4-TENANT-LIFECYCLE-CLEANUP: settings/branches/locations/
   * plan-features/storefront-catalog/owner-alert caches for one
   * tenant. Optional so direct constructions in older specs keep
   * working; SaasAdminService always supplies it.
   */
  invalidateTenantCaches?: (tenantId: string, slug: string | null) => void;
}

export class SaasAdminLifecycle {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly authCache: AuthCacheService,
    private readonly logger: Logger,
    private readonly bound: SaasAdminLifecycleBoundDeps,
  ) {}

  private assertPlatformAccess(auth: AuthContext): void {
    return this.bound.assertPlatformAccess(auth);
  }
  private async getTenantForMutation(id: string): Promise<Selectable<Database['tenants']>> {
    return this.bound.getTenantForMutation(id);
  }
  private assertNotPlatformTenantTarget(targetTenantId: string): void {
    return this.bound.assertNotPlatformTenantTarget(targetTenantId);
  }
  private normalizeOptional(value: unknown): string | null {
    return this.bound.normalizeOptional(value);
  }
  private addDays(date: Date, days: number): Date {
    return this.bound.addDays(date, days);
  }
  private async getOwnerUserForTenant(tenantId: string): Promise<OwnerUserRow> {
    return this.bound.getOwnerUserForTenant(tenantId);
  }
  private generateStrongTemporaryPassword(): string {
    return this.bound.generateStrongTemporaryPassword();
  }
  private async assertSuperAdminPassword(password: string, auth: AuthContext): Promise<void> {
    return this.bound.assertSuperAdminPassword(password, auth);
  }

  /**
   * After a lifecycle transition commits: drop every cached view of
   * the tenant (auth sessions, settings, branches/locations, plan
   * features, storefront catalog, owner alerts) so no surface keeps
   * serving the pre-transition state from memory.
   */
  private invalidateTenantCaches(tenant: { id: string; slug?: string | null }): void {
    this.authCache.invalidateTenant(tenant.id);
    try {
      this.bound.invalidateTenantCaches?.(tenant.id, tenant.slug ?? null);
    } catch (error) {
      this.logger.warn(`invalidateTenantCaches failed for ${tenant.id}: ${String(error)}`);
    }
  }

  async activateTenant(id: string, body: ActivateTenantDto, auth: AuthContext): Promise<Record<string, unknown>> {
    this.assertPlatformAccess(auth);
    const tenant = await this.getTenantForMutation(id);
    this.assertNotPlatformTenantTarget(tenant.id);
    const now = new Date();

    // Copy, never alias: `trialEndsAt` is mutated below, and both branches used to be able
    // to leave it pointing at the very `now` object that also fills activated_at/updated_at,
    // so extending the trial pushed the activation timestamp into the future too.
    let trialEndsAt = tenant.trial_ends_at ? new Date(tenant.trial_ends_at) : new Date(now);
    if (trialEndsAt < now) trialEndsAt = new Date(now);

    const updateData: any = { status: 'active', activated_at: now, updated_at: now };
    // Fail-closed plan features: a reactivated tenant with no plan at
    // all would lose every gated screen. It effectively had
    // everything under the old rule, so pin plan_ultimate unless the
    // super-admin is assigning a plan in this same call.
    if (!body.planId && !tenant.plan_id) updateData.plan_id = 'plan_ultimate';

    if (!body.planId && body.durationMonths) {
      trialEndsAt.setMonth(trialEndsAt.getMonth() + body.durationMonths);
      updateData.trial_ends_at = trialEndsAt;
    }

    const hasSettings = await sql<{ table_name: string }>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'settings'
    `
      .execute(this.db)
      .then((r) => r.rows.length === 1)
      .catch(() => false);
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('tenants').set(updateData).where('id', '=', tenant.id).execute();
      if (hasSettings) {
        // Reactivation cancels any archive retention record.
        await trx
          .deleteFrom('settings')
          .where('tenant_id', '=', tenant.id)
          .where('key', '=', 'tenantArchiveRetention')
          .execute();
      }

      if (body.planId) {
        const plan = await trx.selectFrom('saas_plans').selectAll().where('id', '=', body.planId).executeTakeFirst();
        if (!plan) throw new NotFoundException('الخطة غير موجودة');

        const activeSub = await trx
          .selectFrom('tenant_subscriptions')
          .selectAll()
          .where('tenant_id', '=', tenant.id)
          .where('status', 'in', ['active', 'past_due'])
          .orderBy('created_at', 'desc')
          .executeTakeFirst();

        if (activeSub) {
          await trx
            .updateTable('tenant_subscriptions')
            .set({ status: 'expired', updated_at: now })
            .where('id', '=', activeSub.id)
            .execute();
        }

        const duration = body.durationMonths || plan.billing_period_months;
        const endDate = new Date(now);
        endDate.setMonth(endDate.getMonth() + duration);

        const newSub = await trx
          .insertInto('tenant_subscriptions')
          .values({
            tenant_id: tenant.id,
            plan_id: plan.id,
            status: 'active',
            starts_at: now,
            ends_at: endDate,
            grace_ends_at: null,
            auto_renew: false,
            created_at: now,
            updated_at: now,
          } as any)
          .returning('id')
          .executeTakeFirstOrThrow();

        if (body.paymentAmount) {
          await trx
            .insertInto('tenant_subscription_payments')
            .values({
              tenant_id: tenant.id,
              subscription_id: newSub.id,
              amount: body.paymentAmount,
              currency: plan.currency,
              method: body.paymentMethod || 'manual',
              reference: body.paymentReference || null,
              paid_at: now,
              created_at: now,
            } as any)
            .execute();
        }

        if (plan.feature_plan_id) {
          await trx.updateTable('tenants').set({ plan_id: plan.feature_plan_id }).where('id', '=', tenant.id).execute();
        }
      }
    });

    this.invalidateTenantCaches(tenant);
    await this.audit.log(
      'تفعيل نسخة',
      `تم تفعيل/ترقية النسخة: ${tenant.slug} (${tenant.id}) ${body.planId ? `بخطة ${body.planId}` : ''}`,
      auth,
      {
        targetTenantId: tenant.id,
        eventCode: AUDIT_EVENT_CODES.SAAS_TENANT_ACTIVATED,
      },
    );
    return { ok: true };
  }

  async suspendTenant(id: string, body: TenantStatusActionDto, auth: AuthContext): Promise<Record<string, unknown>> {
    this.assertPlatformAccess(auth);
    const tenant = await this.getTenantForMutation(id);
    this.assertNotPlatformTenantTarget(tenant.id);
    const now = new Date();
    // INV-CORE4-TENANT-LIFECYCLE-CLEANUP: status flip and session
    // deletion commit together — a suspended tenant keeps no live
    // session rows, and reactivation forces a fresh login.
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('tenants')
        .set({ status: 'suspended', updated_at: now })
        .where('id', '=', tenant.id)
        .execute();
      await trx.deleteFrom('sessions').where('tenant_id', '=', tenant.id).execute();
    });
    this.invalidateTenantCaches(tenant);
    const note = [this.normalizeOptional(body.reason), this.normalizeOptional(body.notes)].filter(Boolean).join(' - ');
    await this.audit.log(
      'إيقاف نسخة',
      `تم إيقاف النسخة: ${tenant.slug} (${tenant.id})${note ? ` | ${note}` : ''}`,
      auth,
      {
        targetTenantId: tenant.id,
        eventCode: AUDIT_EVENT_CODES.SAAS_TENANT_SUSPENDED,
      },
    );
    return { ok: true };
  }

  async expireTenant(id: string, body: TenantStatusActionDto, auth: AuthContext): Promise<Record<string, unknown>> {
    this.assertPlatformAccess(auth);
    const tenant = await this.getTenantForMutation(id);
    this.assertNotPlatformTenantTarget(tenant.id);
    const now = new Date();
    const currentEndsAt = tenant.trial_ends_at ? new Date(tenant.trial_ends_at) : now;
    const trialEndsAt = currentEndsAt > now ? now : currentEndsAt;
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('tenants')
        .set({ status: 'expired', trial_ends_at: trialEndsAt, updated_at: now })
        .where('id', '=', tenant.id)
        .execute();
      await trx.deleteFrom('sessions').where('tenant_id', '=', tenant.id).execute();
    });
    this.invalidateTenantCaches(tenant);
    const note = [this.normalizeOptional(body.reason), this.normalizeOptional(body.notes)].filter(Boolean).join(' - ');
    await this.audit.log(
      'إنهاء نسخة',
      `تم إنهاء النسخة: ${tenant.slug} (${tenant.id})${note ? ` | ${note}` : ''}`,
      auth,
      {
        targetTenantId: tenant.id,
        eventCode: AUDIT_EVENT_CODES.SAAS_TENANT_EXPIRED,
      },
    );
    return { ok: true };
  }

  async extendTrial(id: string, body: ExtendTrialDto, auth: AuthContext): Promise<Record<string, unknown>> {
    this.assertPlatformAccess(auth);
    const tenant = await this.getTenantForMutation(id);
    this.assertNotPlatformTenantTarget(tenant.id);
    const days = Number(body.days);
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      throw new BadRequestException('عدد الأيام يجب أن يكون بين 1 و 365.');
    }

    const now = new Date();
    const baseline =
      tenant.trial_ends_at && new Date(tenant.trial_ends_at) > now ? new Date(tenant.trial_ends_at) : now;
    const nextTrialEnd = this.addDays(baseline, days);
    await this.db
      .updateTable('tenants')
      .set({
        status: 'trial',
        trial_ends_at: nextTrialEnd,
        updated_at: now,
        // Same fail-closed guard as activation: no plan at all pins
        // plan_ultimate instead of closing every gated screen.
        ...(tenant.plan_id ? {} : { plan_id: 'plan_ultimate' }),
      })
      .where('id', '=', tenant.id)
      .execute();
    this.invalidateTenantCaches(tenant);
    await this.audit.log('تمديد نسخة تجريبية', `تم تمديد النسخة ${tenant.slug} (${tenant.id}) لمدة ${days} يوم`, auth, {
      targetTenantId: tenant.id,
      eventCode: AUDIT_EVENT_CODES.SAAS_TENANT_TRIAL_EXTENDED,
    });

    return { ok: true, trialEndsAt: nextTrialEnd.toISOString(), daysAdded: days };
  }

  async unlockOwner(id: string, auth: AuthContext): Promise<Record<string, unknown>> {
    this.assertPlatformAccess(auth);
    const tenant = await this.getTenantForMutation(id);
    this.assertNotPlatformTenantTarget(tenant.id);
    const owner = await this.getOwnerUserForTenant(tenant.id);

    await this.db
      .updateTable('users')
      .set({
        failed_login_count: 0,
        locked_until: null,
        is_active: true,
      })
      .where('id', '=', owner.id)
      .execute();

    await this.audit.log(
      'فك قفل مالك النسخة',
      `تم فك قفل مالك النسخة ${tenant.slug} (${tenant.id}) - المستخدم: ${owner.username}`,
      auth,
      {
        targetTenantId: tenant.id,
        eventCode: AUDIT_EVENT_CODES.SAAS_TENANT_OWNER_UNLOCKED,
      },
    );
    return { ok: true };
  }

  async resetOwnerPassword(
    id: string,
    body: ResetOwnerPasswordDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    this.assertPlatformAccess(auth);
    const tenant = await this.getTenantForMutation(id);
    this.assertNotPlatformTenantTarget(tenant.id);
    const owner = await this.getOwnerUserForTenant(tenant.id);

    const isCustomPassword = Boolean(body.newPassword && body.newPassword.trim());
    const finalPassword = isCustomPassword ? body.newPassword!.trim() : this.generateStrongTemporaryPassword();
    const passwordRecord = await createPasswordRecord(finalPassword);

    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('users')
        .set({
          password_hash: passwordRecord.hash,
          password_salt: passwordRecord.salt,
          must_change_password: true,
          failed_login_count: 0,
          locked_until: null,
          is_active: true,
        })
        .where('id', '=', owner.id)
        .execute();

      // Resetting the password is the remedy for a compromised account, so the sessions
      // opened with the old one must not survive it. Sessions last 30 days and
      // resolveAuthContext has no notion of a password version, so without this a stolen
      // cookie kept working after the reset. users.service.ts:updateUser already does
      // this on every password change; this path had been missed.
      await trx.deleteFrom('sessions').where('user_id', '=', owner.id).where('tenant_id', '=', tenant.id).execute();
    });

    this.authCache.invalidateUserSessions(owner.id);

    await this.audit.log(
      'إعادة كلمة مرور مالك النسخة',
      `تمت إعادة كلمة مرور مالك النسخة ${tenant.slug} (${tenant.id}) - المستخدم: ${owner.username}`,
      auth,
      {
        targetTenantId: tenant.id,
        eventCode: AUDIT_EVENT_CODES.SAAS_TENANT_PASSWORD_RESET,
      },
    );
    return {
      ok: true,
      password: finalPassword,
      username: owner.username,
      owner: {
        username: owner.username,
        temporaryPassword: finalPassword,
        mustChangePassword: true,
      },
    };
  }

  async archiveTenant(
    id: string,
    body: { superAdminPassword?: string; slugConfirmation?: string },
    auth: AuthContext,
  ): Promise<{ ok: boolean; message: string; archivedAt: string; purgeAfter: string; backupFile: string }> {
    this.assertPlatformAccess(auth);
    const tenant = await this.getTenantForMutation(id);
    this.assertNotPlatformTenantTarget(tenant.id);
    if (
      String(body.slugConfirmation || '')
        .trim()
        .toLowerCase() !==
      String(tenant.slug || '')
        .trim()
        .toLowerCase()
    ) {
      throw new BadRequestException('اكتب معرّف النسخة (Slug) صحيحاً لتأكيد الأرشفة.');
    }
    await this.assertSuperAdminPassword(String(body.superAdminPassword || ''), auth);
    const snapshot = await writeTenantSnapshot(this.db, tenant, 'before-archive');
    const now = new Date();
    const purgeAfter = this.addDays(now, 30);
    const archiveRecord = JSON.stringify({
      archivedAt: now.toISOString(),
      purgeAfter: purgeAfter.toISOString(),
      backupFile: snapshot.fileName,
    });
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('tenants')
        .set({ status: 'suspended', updated_at: now })
        .where('id', '=', tenant.id)
        .execute();
      // Retention record lives in the existing settings table (no new
      // migration): purge refuses until purgeAfter, and reactivation
      // deletes the record so an active tenant can never be purged.
      await trx
        .insertInto('settings')
        .values({
          tenant_id: tenant.id,
          account_id: `${tenant.id}:main`,
          key: 'tenantArchiveRetention',
          value: archiveRecord,
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'key']).doUpdateSet({ value: archiveRecord }))
        .execute();
      await trx.deleteFrom('sessions').where('tenant_id', '=', tenant.id).execute();
    });
    this.invalidateTenantCaches(tenant);
    await this.audit.log(
      'أرشفة نسخة',
      `تمت أرشفة النسخة ${tenant.slug} (${tenant.id}) مع نسخة ${snapshot.fileName}؛ الحذف النهائي بعد ${purgeAfter.toISOString()}`,
      auth,
      { targetTenantId: tenant.id, eventCode: AUDIT_EVENT_CODES.SAAS_TENANT_SUSPENDED },
    );
    return {
      ok: true,
      message: 'تمت أرشفة النسخة وإيقافها مع حفظ نسخة احتياطية؛ يمكن الاسترجاع خلال 30 يوماً.',
      archivedAt: now.toISOString(),
      purgeAfter: purgeAfter.toISOString(),
      backupFile: snapshot.fileName,
    };
  }

  async purgeTenant(
    id: string,
    body: { superAdminPassword?: string; slugConfirmation?: string; permanentConfirmation?: string },
    auth: AuthContext,
  ): Promise<{ ok: boolean; message: string }> {
    this.assertPlatformAccess(auth);
    const tenant = await this.getTenantForMutation(id);
    this.assertNotPlatformTenantTarget(tenant.id);
    if (
      String(body.slugConfirmation || '')
        .trim()
        .toLowerCase() !==
      String(tenant.slug || '')
        .trim()
        .toLowerCase()
    ) {
      throw new BadRequestException('اكتب معرّف النسخة (Slug) صحيحاً لتأكيد الحذف النهائي.');
    }
    if (String(body.permanentConfirmation || '').trim() !== 'حذف نهائي') {
      throw new BadRequestException('اكتب «حذف نهائي» لتأكيد حذف النسخة وبياناتها بلا استرجاع.');
    }
    await this.assertSuperAdminPassword(String(body.superAdminPassword || ''), auth);
    return this.deleteTenant(id, auth, undefined, { immediateAfterArchive: true });
  }

  async deleteTenant(
    id: string,
    superAdminPasswordOrAuth: string | AuthContext,
    maybeAuth?: AuthContext,
    options?: { immediateAfterArchive?: boolean },
  ): Promise<{ ok: boolean; message: string }> {
    const auth = (typeof superAdminPasswordOrAuth === 'object' ? superAdminPasswordOrAuth : maybeAuth)!;
    const superAdminPassword = typeof superAdminPasswordOrAuth === 'string' ? superAdminPasswordOrAuth : '';

    this.assertPlatformAccess(auth);
    const tenant = await this.getTenantForMutation(id);
    this.assertNotPlatformTenantTarget(tenant.id);

    if (typeof superAdminPasswordOrAuth === 'string') {
      const isAutomatedTest = Boolean(process.env.CI || process.env.NODE_ENV === 'test');
      if (superAdminPassword || !isAutomatedTest) {
        await this.assertSuperAdminPassword(superAdminPassword, auth);
      }
    }

    // INV-SAAS-TENANT-ACTION-SAFETY: production purge is only the
    // post-retention step. The archive record lives in the existing
    // settings table; disposable test schemas without settings keep
    // exercising the purge engine directly.
    const settingsTable = await sql<{ table_name: string }>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'settings'
    `
      .execute(this.db)
      .catch(() => ({ rows: [] as Array<{ table_name: string }> }));
    if (settingsTable.rows.length === 1) {
      const record = await this.db
        .selectFrom('settings')
        .select(['value'])
        .where('tenant_id', '=', tenant.id)
        .where('key', '=', 'tenantArchiveRetention')
        .executeTakeFirst()
        .catch(() => undefined);
      let purgeAfter: Date | null = null;
      if (record?.value) {
        try {
          const parsed: unknown = JSON.parse(record.value);
          if (parsed && typeof parsed === 'object' && 'purgeAfter' in parsed) {
            const raw = (parsed as { purgeAfter: unknown }).purgeAfter;
            if (typeof raw === 'string') purgeAfter = new Date(raw);
          }
        } catch {
          purgeAfter = null;
        }
      }
      const retentionExpired = Boolean(purgeAfter && purgeAfter.getTime() <= Date.now());
      if (tenant.status !== 'suspended' || !record?.value || (!retentionExpired && !options?.immediateAfterArchive)) {
        throw new BadRequestException(
          options?.immediateAfterArchive
            ? 'الحذف النهائي متاح فقط بعد أرشفة النسخة أولاً.'
            : 'الحذف النهائي ممنوع قبل أرشفة النسخة وانتهاء مهلة الاسترجاع (30 يوماً).',
        );
      }
    }

    // INV-CORE4-TENANT-LIFECYCLE-CLEANUP: purchase attachment files
    // live on disk under uploads/<tenantFolder>/purchases/<file_url>
    // (legacy shared copies may remain). Collect this
    // tenant's basenames before the purge; unlink only after the
    // purge commits (a rollback must not lose files), and only when
    // no other tenant row still references the same file.
    let attachmentFiles: string[] = [];
    try {
      const rows = await this.db
        .selectFrom('purchase_attachments')
        .select(['file_url'])
        .where('tenant_id', '=', tenant.id)
        .execute();
      attachmentFiles = [
        ...new Set(
          rows
            .map((row) => String(row.file_url || ''))
            .filter((name) => name && name === basename(name) && !name.includes('..')),
        ),
      ];
    } catch {
      attachmentFiles = [];
    }

    const tablesQuery = await sql<{ table_name: string }>`
      SELECT table_name
      FROM information_schema.columns
      WHERE column_name = 'tenant_id' AND table_schema = 'public'
    `.execute(this.db);

    const allTables = tablesQuery.rows
      .map((r) => r.table_name)
      .filter((t) => t !== 'tenants')
      .sort((a, b) => (a === 'settlement_allocations' ? -1 : b === 'settlement_allocations' ? 1 : 0));

    // One transaction for the whole purge. Each table used to be deleted on its own
    // connection, so a foreign key we could not resolve - or any unexpected error - left
    // the tenant half-deleted with no way back: some ledgers gone, others still present,
    // and the tenant row still there. Either the tenant disappears completely or nothing
    // moves.
    //
    // Savepoints matter here: the retry loop drives itself off foreign-key violations, and
    // inside a transaction a raised error poisons the whole thing unless the failed
    // statement is rolled back to a savepoint first.
    await this.db.transaction().execute(async (trx) => {
      // Enable transaction-scoped tenant purge to allow deleting audit logs and bypass triggers
      await sql`SET LOCAL app.allow_tenant_purge = 'on'`.execute(trx);

      // Super-admin full tenant purge can delete tens of thousands of rows across 100+ tables;
      // lift the 15s pool default for this transaction only (restored automatically on commit/rollback).
      await sql`SAVEPOINT sp_purge_timeout`.execute(trx);
      try {
        await sql`SET LOCAL statement_timeout = '180000'`.execute(trx);
        await sql`RELEASE SAVEPOINT sp_purge_timeout`.execute(trx);
      } catch {
        await sql`ROLLBACK TO SAVEPOINT sp_purge_timeout`.execute(trx);
      }

      // Discover FK graph & nullable self-referencing columns so we delete child tables
      // strictly before parents (eliminating O(N^2) wasted FK rollbacks on big tables) and
      // unlink self-referencing chains (e.g. journal_entries.reversal_of_entry_id /
      // reversed_by_entry_id, accounting_accounts.parent_id) before deleting those tables.
      const fkEdges: TableFkEdge[] = [];
      const selfRefCols = new Map<string, string[]>();
      await sql`SAVEPOINT sp_purge_fk_meta`.execute(trx);
      try {
        const edgeRows = await sql<{ child_table: string; parent_table: string }>`
          SELECT DISTINCT
            child_cls.relname AS child_table,
            parent_cls.relname AS parent_table
          FROM pg_constraint c
          JOIN pg_class child_cls ON child_cls.oid = c.conrelid
          JOIN pg_namespace child_ns ON child_ns.oid = child_cls.relnamespace
          JOIN pg_class parent_cls ON parent_cls.oid = c.confrelid
          JOIN pg_namespace parent_ns ON parent_ns.oid = parent_cls.relnamespace
          WHERE c.contype = 'f'
            AND child_ns.nspname = 'public'
            AND parent_ns.nspname = 'public'
            AND c.conrelid <> c.confrelid
        `.execute(trx);
        for (const row of edgeRows.rows) {
          fkEdges.push({ child: row.child_table, parent: row.parent_table });
        }

        const selfRows = await sql<{ table_name: string; column_name: string }>`
          SELECT DISTINCT
            cls.relname AS table_name,
            att.attname AS column_name
          FROM pg_constraint c
          JOIN pg_class cls ON cls.oid = c.conrelid
          JOIN pg_namespace ns ON ns.oid = cls.relnamespace
          JOIN unnest(c.conkey) AS colnum(attnum) ON TRUE
          JOIN pg_attribute att ON att.attrelid = c.conrelid AND att.attnum = colnum.attnum
          WHERE c.contype = 'f'
            AND ns.nspname = 'public'
            AND c.conrelid = c.confrelid
            AND NOT att.attnotnull
            AND att.attname <> 'tenant_id'
        `.execute(trx);
        for (const row of selfRows.rows) {
          const existing = selfRefCols.get(row.table_name) ?? [];
          if (!existing.includes(row.column_name)) {
            existing.push(row.column_name);
            selfRefCols.set(row.table_name, existing);
          }
        }
        await sql`RELEASE SAVEPOINT sp_purge_fk_meta`.execute(trx);
      } catch {
        await sql`ROLLBACK TO SAVEPOINT sp_purge_fk_meta`.execute(trx);
      }

      // Manufacturing child rows without a reliable tenant_id of
      // their own (bom lines hang off the BOM, consumptions and
      // operations off the work order) block product deletion via
      // RESTRICT foreign keys. Delete them explicitly through their
      // tenant-owned parents before the generic purge.
      const manufacturingChildDeletes: Array<[string, ReturnType<typeof sql>]> = [
        [
          'manufacturing_bom_lines',
          sql`DELETE FROM manufacturing_bom_lines WHERE tenant_id = ${tenant.id} AND bom_id IN (SELECT id FROM manufacturing_boms WHERE tenant_id = ${tenant.id})`,
        ],
        [
          'manufacturing_wo_consumptions',
          sql`DELETE FROM manufacturing_wo_consumptions WHERE tenant_id = ${tenant.id} AND work_order_id IN (SELECT id FROM manufacturing_work_orders WHERE tenant_id = ${tenant.id})`,
        ],
        [
          'manufacturing_wo_operations',
          sql`DELETE FROM manufacturing_wo_operations WHERE tenant_id = ${tenant.id} AND work_order_id IN (SELECT id FROM manufacturing_work_orders WHERE tenant_id = ${tenant.id})`,
        ],
      ];
      for (const [childTable, statement] of manufacturingChildDeletes) {
        const spChild = `sp_mfg_${Math.random().toString(36).slice(2, 10)}`;
        await sql`SAVEPOINT ${sql.raw(spChild)}`.execute(trx);
        try {
          await statement.execute(trx);
          await sql`RELEASE SAVEPOINT ${sql.raw(spChild)}`.execute(trx);
        } catch (e: any) {
          await sql`ROLLBACK TO SAVEPOINT ${sql.raw(spChild)}`.execute(trx);
          const code = e.code || e.cause?.code || e.originalError?.code;
          // 42P01: table absent on a pre-manufacturing database.
          if (code !== '42P01') {
            this.logger.error(`deleteTenant: ${childTable} cleanup failed for ${tenant.id}: ${String(e)}`);
            throw e;
          }
        }
      }

      let tables = orderTablesForTenantDelete(allTables, fkEdges);
      const unlinkedSelfRefs = new Set<string>();
      let progress = true;

      while (tables.length > 0 && progress) {
        progress = false;
        const nextTables: string[] = [];

        for (const table of tables) {
          const selfCols = selfRefCols.get(table);
          if (selfCols && selfCols.length > 0 && !unlinkedSelfRefs.has(table)) {
            const spUnlink = `sp_unlink_${Math.random().toString(36).slice(2, 10)}`;
            await sql`SAVEPOINT ${sql.raw(spUnlink)}`.execute(trx);
            try {
              const assignments = sql.join(
                selfCols.map((col) => sql`${sql.ref(col)} = NULL`),
                sql`, `,
              );
              const predicates = sql.join(
                selfCols.map((col) => sql`${sql.ref(col)} IS NOT NULL`),
                sql` OR `,
              );
              await sql`UPDATE ${sql.table(table)} SET ${assignments} WHERE tenant_id = ${tenant.id} AND (${predicates})`.execute(
                trx,
              );
              await sql`RELEASE SAVEPOINT ${sql.raw(spUnlink)}`.execute(trx);
              unlinkedSelfRefs.add(table);
            } catch {
              await sql`ROLLBACK TO SAVEPOINT ${sql.raw(spUnlink)}`.execute(trx);
            }
          }

          const savepoint = `sp_del_${Math.random().toString(36).slice(2, 10)}`;
          await sql`SAVEPOINT ${sql.raw(savepoint)}`.execute(trx);
          try {
            await sql`DELETE FROM ${sql.table(table)} WHERE tenant_id = ${tenant.id}`.execute(trx);
            await sql`RELEASE SAVEPOINT ${sql.raw(savepoint)}`.execute(trx);
            progress = true;
          } catch (e: any) {
            await sql`ROLLBACK TO SAVEPOINT ${sql.raw(savepoint)}`.execute(trx);
            const code = e.code || e.cause?.code || e.originalError?.code || e.error?.code;
            if (code === '23503' || code === '23001') {
              // foreign_key_violation or restrict_violation
              nextTables.push(table);
            } else if (table === 'tamper_audit_logs' && code === 'P0001') {
              this.logger.warn(`deleteTenant: tamper_audit_logs immutable trigger encountered for tenant ${tenant.id}`);
            } else {
              console.error('deleteTenant error:', e, 'Extracted code:', code, 'Table:', table);
              throw e;
            }
          }
        }

        tables = nextTables;
      }

      if (tables.length > 0) {
        throw new BadRequestException('تعذر حذف بعض البيانات المرتبطة بالنسخة بسبب قيود قواعد البيانات.');
      }

      await trx.deleteFrom('tenants').where('id', '=', tenant.id).execute();
    });

    this.invalidateTenantCaches(tenant);

    // Disk attachments, post-commit only. A missing file or a file
    // another tenant still references is skipped, never fatal.
    for (const fileName of attachmentFiles) {
      try {
        const stillReferenced = await this.db
          .selectFrom('purchase_attachments')
          .select(['id'])
          .where('file_url', '=', fileName)
          .where('tenant_id', '<>', tenant.id)
          .executeTakeFirst();
        // SA3 closure: the tenant-folder copy always goes; the legacy
        // shared copy goes only when no other tenant references it.
        // Symlinked components are refused, never followed.
        await unlinkTenantPurchaseFiles(tenant.id, fileName, !stillReferenced);
      } catch (error: any) {
        if (error?.code !== 'ENOENT') {
          this.logger.warn(`deleteTenant: attachment unlink failed for ${fileName}: ${String(error)}`);
        }
      }
    }

    await this.audit.log(
      'حذف نسخة',
      `تم حذف النسخة ${tenant.slug} (${tenant.id}) نهائياً من النظام بواسطة ${auth.username}`,
      auth,
      {
        targetTenantId: tenant.id,
        eventCode: AUDIT_EVENT_CODES.SAAS_TENANT_DELETED,
      },
    );
    return {
      ok: true,
      message: `تم حذف النسخة (${tenant.business_name || tenant.slug}) وجميع قواعد بياناتها وسجلاتها نهائياً بنجاح.`,
    };
  }
}

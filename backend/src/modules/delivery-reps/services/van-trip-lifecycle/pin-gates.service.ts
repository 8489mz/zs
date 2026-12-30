import { Injectable } from '@nestjs/common';
import { loadVanBlindSettings } from '../van-blind-settings.helper';
import { Kysely, sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { phoneIdentifiersMatch } from '../../../../common/utils/rep-linked-user.util';
import { Database } from '../../../../database/database.types';
import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { VanFraudRadarService } from '../van-fraud-radar.service';
import { authorizeManagerSecret } from '../../../../common/utils/manager-approval';
import { verifyActiveDiscountOtp } from '../van-discount-approval-otp.service';

@Injectable()
export class VanTripPinGatesService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly vanFraudRadarService: VanFraudRadarService,
  ) {}

  private get anyDb(): any {
    return this.db;
  }

  /**
   * Verifies a supervisor approval secret via the ONE shared
   * manager-approval rule (INV-SPIRIT-MANAGER-APPROVAL-SHARED /
   * INV-VAN-SUPERVISOR-PIN-AUTHORIZED): the shared manager PIN from
   * settings (bcrypt via authorizeManagerSecret; a legacy plaintext
   * stored value verifies once then hashes in place) or the login
   * password of an ACTIVE admin / super_admin. Plaintext
   * users.pin / pin_hash and delivery_representatives.pin_hash are
   * NEVER compared here: a bcrypt hash can never match a plaintext
   * comparison, so hashed PINs could never verify under the old code.
   * Maker-checker still enforced where the secret is attributable:
   * account mode carries the approver id, so the rep's own login
   * password approving his own operation is refused; PIN mode
   * carries no id — the shared PIN belongs to no single user, so no
   * attribution is invented (same honest limit as cash-drawer).
   * A shared-PIN approval therefore records no individual
   * (settled_by / supervisor_id / journal created_by stay null);
   * the old "first supervisor by id" attribution was false and is gone.
   */
  async verifySupervisorPin(
    tenantId: string,
    pinInput?: string | null,
    repId?: number | null,
    queryable?: any,
    accountId?: string | null,
  ): Promise<{
    approved: boolean;
    supervisorId?: number;
    supervisorName?: string;
    supervisorRole?: string;
    // M18 (INV-REP-VAN-MONEY-AUDIT-ATTRIBUTION): HOW the approval
    // was given. 'pin' carries no user id (the shared PIN belongs to
    // no single user) — callers must record supervisor_id NULL plus
    // this mode, never fabricate an id; 'account' and 'otp' carry the
    // approving supervisor's id in supervisorId.
    approvalMode?: 'pin' | 'account' | 'otp';
    otpId?: number;
  }> {
    const cleanPin = String(pinInput || '').trim();
    if (!cleanPin) {
      return { approved: false };
    }

    const dbConn = queryable || this.anyDb;
    // Maker-checker needs the rep's linked login id only. The rep's
    // stored PIN values are never read for comparison here.
    let repUserId: number | null = null;
    if (repId && Number(repId) > 0) {
      const repRow = await dbConn
        .selectFrom('delivery_representatives')
        .select(['phone'])
        .where('id', '=', Number(repId))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (repRow?.phone) {
        const tenantUsers = await dbConn.selectFrom('users').selectAll().where('tenant_id', '=', tenantId).execute();
        const repUser = (tenantUsers || []).find(
          (u: any) => phoneIdentifiersMatch(u.phone, repRow.phone) || phoneIdentifiersMatch(u.username, repRow.phone),
        );
        if (repUser) {
          repUserId = Number(repUser.id);
        }
      }
    }

    // One-time 6-digit supervisor discount OTP check (fast-path:
    // skipped for non-6-digit secrets, fails soft if table is absent).
    const otpMatch = await verifyActiveDiscountOtp(dbConn, {
      tenantId,
      codeInput: cleanPin,
      repId,
      repUserId,
    });
    if (otpMatch) {
      if (otpMatch.selfApproval) {
        await this.vanFraudRadarService.recordSuspicionEvent({
          tenantId,
          repId: repId ? Number(repId) : null,
          eventCode: 'VAN_SUSPICION_SELF_APPROVAL',
          wasBlocked: true,
          severity: 'critical',
          titleAr: 'محاولة اعتماد ذاتي من المندوب لنفسه (خرق فصل المهام Maker-Checker)',
          detailsAr: 'حاول المندوب استخدام كود موافقة (OTP) أصدره لنفسه في الميدان بدلاً من المشرف.',
          actorUserId: repUserId,
        });
        throw new AppError(
          'لا يجوز لمندوب المبيعات استخدام كود موافقة أصدره لنفسه طبقاً لمبدأ فصل المهام الرقابي (Maker-Checker)',
          'MAKER_CHECKER_SELF_APPROVAL',
          403,
        );
      }
      return {
        approved: true,
        supervisorId: otpMatch.supervisorId,
        supervisorName: otpMatch.supervisorName,
        supervisorRole: 'supervisor',
        approvalMode: 'otp',
        otpId: otpMatch.otpId,
      };
    }

    // The shared rule needs tenant + account scope. Every production
    // caller passes its accountId; a direct caller that does not gets
    // the tenant's earliest user account as a best effort, and a
    // tenant with no users at all fails closed in requireTenantScope.
    let scopeAccountId = String(accountId || '').trim();
    if (!scopeAccountId) {
      try {
        const scopeUser = await dbConn
          .selectFrom('users')
          .select(['account_id'])
          .where('tenant_id', '=', tenantId)
          .orderBy('id', 'asc')
          .executeTakeFirst();
        scopeAccountId = String(scopeUser?.account_id || '').trim();
      } catch {
        scopeAccountId = '';
      }
    }
    const approvalAuth: AuthContext = {
      userId: 0,
      sessionId: 'van-supervisor-pin',
      username: 'supervisor-pin',
      role: 'supervisor',
      permissions: [],
      tenantId,
      accountId: scopeAccountId,
    };

    let approval: { mode: 'pin' | 'account'; authorizedByName: string; authorizedById?: number };
    try {
      approval = await authorizeManagerSecret(dbConn, approvalAuth, cleanPin);
    } catch (err) {
      const code = (err as AppError)?.code;
      if (code === 'MANAGER_AUTH_INVALID' || code === 'MANAGER_AUTH_REQUIRED') {
        await this.vanFraudRadarService.recordSuspicionEvent({
          tenantId,
          repId: repId ? Number(repId) : null,
          eventCode: 'VAN_SUSPICION_INVALID_PIN',
          wasBlocked: true,
          severity: 'high',
          titleAr: 'إدخال رمز اعتماد مشرف (PIN) خاطئ أو غير مصرح',
          detailsAr: 'حاول المندوب إدخال رمز اعتماد مشرف غير صحيح لتمرير عملية استثنائية في الميدان.',
          // M18: the actor is the rep entering the PIN.
          actorUserId: repUserId,
        });
        throw new AppError(
          'رمز اعتماد المشرف (PIN) غير صحيح أو غير مصرح له بالاعتماد الاستثنائي',
          'INVALID_SUPERVISOR_PIN',
          403,
        );
      }
      throw err;
    }

    // Account mode carries attribution, so the rep approving his own
    // operation with his own login password is refused here. PIN mode
    // carries no id and is never attributed to any user.
    if (
      approval.mode === 'account' &&
      approval.authorizedById &&
      repUserId &&
      Number(approval.authorizedById) === repUserId
    ) {
      await this.vanFraudRadarService.recordSuspicionEvent({
        tenantId,
        repId: repId ? Number(repId) : null,
        eventCode: 'VAN_SUSPICION_SELF_APPROVAL',
        wasBlocked: true,
        severity: 'critical',
        titleAr: 'محاولة اعتماد ذاتي من المندوب لنفسه (خرق فصل المهام Maker-Checker)',
        detailsAr: 'حاول المندوب إدخال رمزه السري الشخصي لاعتماد عملية استثنائية لنفسه في الميدان بدلاً من المشرف.',
        // M18: the actor is the rep attempting the self-approval.
        actorUserId: repUserId,
      });
      throw new AppError(
        'لا يجوز لمندوب المبيعات استخدام رمزه الشخصي لاعتماد عملياته الميدانية طبقاً لمبدأ فصل المهام الرقابي (Maker-Checker)',
        'MAKER_CHECKER_SELF_APPROVAL',
        403,
      );
    }

    if (approval.mode === 'account') {
      if (approval.authorizedById) {
        const supervisorUser = await dbConn
          .selectFrom('users')
          .select(['role', sql<string>`coalesce(display_name, username)`.as('name')])
          .where('id', '=', Number(approval.authorizedById))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        return {
          approved: true,
          supervisorId: Number(approval.authorizedById),
          supervisorName: String(supervisorUser?.name || approval.authorizedByName || 'مشرف معتمد'),
          supervisorRole: String(supervisorUser?.role || 'admin'),
          approvalMode: 'account',
        };
      }
      return {
        approved: true,
        supervisorName: String(approval.authorizedByName || 'مشرف معتمد'),
        supervisorRole: 'admin',
        approvalMode: 'account',
      };
    }

    return {
      approved: true,
      supervisorName: String(approval.authorizedByName || 'اعتماد المدير'),
      supervisorRole: 'supervisor',
      approvalMode: 'pin',
    };
  }

  /**
   * Owner decision 2026-12-24: no supervisor PIN in any van flow —
   * settlement never requires one, whatever the legacy
   * vanSettlementRequireSupervisorPin setting says. The rep settles
   * alone and control is the admin's post-close review. The setting
   * key stays harmless for older clients; this always reads false.
   */
  async isSupervisorPinRequiredForSettlement(_tenantId: string): Promise<boolean> {
    return false;
  }

  /**
   * Checks whether the tenant enforces blind cash settlement for van trips.
   * In blind settlement mode, expected cash target and breakdown are hidden from the representative,
   * requiring physical cash counting without target confirmation.
   * Configurable via system settings (vanSettlementBlindMode).
   */
  async isBlindSettlementEnabled(tenantId: string): Promise<boolean> {
    const settings = await loadVanBlindSettings(this.anyDb, tenantId);
    return settings.blindCash;
  }
}

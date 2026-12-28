import { Inject, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { Database } from '../../database/database.types';
import { KYSELY_DB } from '../../database/database.constants';
import type { AuthContext } from '../auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../auth/utils/tenant-boundary';

// M18 (INV-REP-VAN-MONEY-AUDIT-ATTRIBUTION): userId is nullable —
// a driver-originated action whose rep has no linked login, and a
// shared-manager-PIN approval, carry NO identified user, and the row
// must record null, never a fabricated 0 or the tenant's first user.
// The insert already wrote `actor.userId ?? null`; the type now says
// what the database column always allowed.
type AuditActor = Omit<Pick<AuthContext, 'userId' | 'tenantId' | 'accountId'>, 'userId'> & {
  userId: number | null;
} & Pick<Partial<AuthContext>, 'impersonatedBy'>;

/** Stable event codes consumed by detection logic (fraud radar, alerting). */
export const AUDIT_EVENT_CODES = {
  POS_CART_ITEM_REMOVED: 'POS_CART_ITEM_REMOVED',
  POS_CART_QTY_DECREASED: 'POS_CART_QTY_DECREASED',
  POS_DRAFT_SALE_CANCELLED: 'POS_DRAFT_SALE_CANCELLED',
  POS_NO_SALE_DRAWER_OPEN: 'POS_NO_SALE_DRAWER_OPEN',
  POS_RECEIPT_REPRINTED: 'POS_RECEIPT_REPRINTED',
  POS_HELD_SALE_DELETED: 'POS_HELD_SALE_DELETED',
  POS_WEIGHTED_BARCODE_REPLAY: 'POS_WEIGHTED_BARCODE_REPLAY',
  POS_UNKNOWN_BARCODE_SCAN: 'POS_UNKNOWN_BARCODE_SCAN',
  POS_DRAFT_PREVIEW_PRINTED: 'POS_DRAFT_PREVIEW_PRINTED',
  POS_DISCOUNT_OVERRIDE: 'POS_DISCOUNT_OVERRIDE',
  POS_SALE_RETURN: 'POS_SALE_RETURN',
  CASHIER_SHIFT_HANDOVER_DISCREPANCY: 'CASHIER_SHIFT_HANDOVER_DISCREPANCY',
  INVENTORY_DAMAGE_RECORDED: 'INVENTORY_DAMAGE_RECORDED',
  INVENTORY_NEGATIVE_ADJUSTMENT: 'INVENTORY_NEGATIVE_ADJUSTMENT',
  INVENTORY_TRANSFER_SHORTAGE: 'INVENTORY_TRANSFER_SHORTAGE',
  INVENTORY_IN_TRANSIT_OVERDUE: 'INVENTORY_IN_TRANSIT_OVERDUE',
  DELIVERY_CUSTODY_CAP_BLOCKED: 'DELIVERY_CUSTODY_CAP_BLOCKED',
  SAAS_TENANT_TRIAL_CREATED: 'SAAS_TENANT_TRIAL_CREATED',
  SAAS_TENANT_ACTIVATED: 'SAAS_TENANT_ACTIVATED',
  SAAS_TENANT_SUSPENDED: 'SAAS_TENANT_SUSPENDED',
  SAAS_TENANT_EXPIRED: 'SAAS_TENANT_EXPIRED',
  SAAS_TENANT_TRIAL_EXTENDED: 'SAAS_TENANT_TRIAL_EXTENDED',
  SAAS_TENANT_DELETED: 'SAAS_TENANT_DELETED',
  SAAS_TENANT_PLAN_UPDATED: 'SAAS_TENANT_PLAN_UPDATED',
  SAAS_TENANT_FEATURE_OVERRIDE: 'SAAS_TENANT_FEATURE_OVERRIDE',
  SAAS_TENANT_SLUG_UPDATED: 'SAAS_TENANT_SLUG_UPDATED',
  SAAS_TENANT_PASSWORD_RESET: 'SAAS_TENANT_PASSWORD_RESET',
  SAAS_TENANT_OWNER_UNLOCKED: 'SAAS_TENANT_OWNER_UNLOCKED',
  SAAS_SUBSCRIPTION_RENEWED: 'SAAS_SUBSCRIPTION_RENEWED',
  SAAS_PAYMENT_RECORDED: 'SAAS_PAYMENT_RECORDED',
  SAAS_IMPERSONATION_STARTED: 'SAAS_IMPERSONATION_STARTED',
  SAAS_IMPERSONATION_ENDED: 'SAAS_IMPERSONATION_ENDED',
  // Repeated wrong manager-secret attempts (manager-approval.ts writes
  // this at the 3rd failure inside 15 minutes; lockout at the 5th).
  MANAGER_SECRET_REPEATED_FAILURE: 'MANAGER_SECRET_REPEATED_FAILURE',
  AUTH_PASSWORD_RESET_REQUESTED: 'AUTH_PASSWORD_RESET_REQUESTED',
  AUTH_PASSWORD_RESET_COMPLETED: 'AUTH_PASSWORD_RESET_COMPLETED',
  EMPLOYEE_PIN_SET: 'EMPLOYEE_PIN_SET',
  VAN_SUSPICION_INVALID_PIN: 'VAN_SUSPICION_INVALID_PIN',
  VAN_SUSPICION_SELF_APPROVAL: 'VAN_SUSPICION_SELF_APPROVAL',
  VAN_SUSPICION_PRICE_MANIPULATION: 'VAN_SUSPICION_PRICE_MANIPULATION',
  VAN_SUSPICION_UNAUTHORIZED_BONUS: 'VAN_SUSPICION_UNAUTHORIZED_BONUS',
  VAN_SUSPICION_CREDIT_BYPASS: 'VAN_SUSPICION_CREDIT_BYPASS',
  VAN_SUSPICION_FAKE_CARD_PAYMENT: 'VAN_SUSPICION_FAKE_CARD_PAYMENT',
  VAN_SUSPICION_EXPENSE_ABUSE: 'VAN_SUSPICION_EXPENSE_ABUSE',
  VAN_SUSPICION_CROSS_REP_COLLECTION: 'VAN_SUSPICION_CROSS_REP_COLLECTION',
  // Owner decision 2026-12-24: selling to another rep's customer no
  // longer blocks (the assigned rep may be sick at home) — the sale
  // posts and this signal tells management it happened.
  VAN_SUSPICION_CROSS_REP_SALE: 'VAN_SUSPICION_CROSS_REP_SALE',
  VAN_SUSPICION_FRAUDULENT_RETURN: 'VAN_SUSPICION_FRAUDULENT_RETURN',
  VAN_SUSPICION_ODOMETER_ROLLBACK: 'VAN_SUSPICION_ODOMETER_ROLLBACK',
  VAN_SUSPICION_UNAUTHORIZED_LOAD_OR_SETTLE: 'VAN_SUSPICION_UNAUTHORIZED_LOAD_OR_SETTLE',
  VAN_SUSPICION_GEOFENCE_VIOLATION: 'VAN_SUSPICION_GEOFENCE_VIOLATION',
  VAN_SUSPICION_SETTLEMENT_SHORTAGE: 'VAN_SUSPICION_SETTLEMENT_SHORTAGE',
  // GPS customer-location learning (2026-12-23): fake-customer
  // signals (duplicate phone, first credit sale without GPS, sales
  // with no consistent learned location). Signal only, never a block.
  VAN_SUSPICION_FAKE_CUSTOMER: 'VAN_SUSPICION_FAKE_CUSTOMER',
  // Anti-coffee-shop cluster (owner Neon package 2026-12-24): 3+
  // different customers confirmed within the same 50m. Signal only.
  VAN_SUSPICION_LOCATION_CLUSTER: 'VAN_SUSPICION_LOCATION_CLUSTER',
  // Owner radar Telegram round (2026-12-25): codes the van gates
  // already emitted as literals, now canonical, plus the three new
  // aggregate detectors (same-place invoices, device-date change,
  // repeated settlement shortage). Signal only, never a block.
  VAN_SUSPICION_DISCOUNT_ABOVE_LIMIT: 'VAN_SUSPICION_DISCOUNT_ABOVE_LIMIT',
  VAN_SUSPICION_UNAUTHORIZED_CASH_DISCOUNT: 'VAN_SUSPICION_UNAUTHORIZED_CASH_DISCOUNT',
  VAN_SUSPICION_CASH_COLLECTION_FLAG: 'VAN_SUSPICION_CASH_COLLECTION_FLAG',
  VAN_SUSPICION_CREDIT_LIMIT_FLAG: 'VAN_SUSPICION_CREDIT_LIMIT_FLAG',
  VAN_SUSPICION_MANY_INVOICES_SAME_PLACE: 'VAN_SUSPICION_MANY_INVOICES_SAME_PLACE',
  VAN_SUSPICION_DATE_CHANGE_ATTEMPT: 'VAN_SUSPICION_DATE_CHANGE_ATTEMPT',
  VAN_SUSPICION_REPEATED_SETTLEMENT_SHORTAGE: 'VAN_SUSPICION_REPEATED_SETTLEMENT_SHORTAGE',
  // M18 (INV-REP-VAN-MONEY-AUDIT-ATTRIBUTION): one audit row per van
  // money action, naming the real actor — the van money actions
  // previously wrote no audit.log row at all.
  VAN_FIELD_SALE: 'VAN_FIELD_SALE',
  VAN_OFFLINE_OLD_PRICE_SALE: 'VAN_OFFLINE_OLD_PRICE_SALE',
  VAN_FIELD_COLLECTION: 'VAN_FIELD_COLLECTION',
  VAN_TRIP_SETTLEMENT: 'VAN_TRIP_SETTLEMENT',
  VAN_TRIP_SETTLEMENT_SUBMITTED: 'VAN_TRIP_SETTLEMENT_SUBMITTED',
  // INV-VAN-TRIP-STARTED-AUDIT: the trip start is a lifecycle event
  // (not a money action), audited so the admin log shows the trip
  // opening, not just its settlement.
  // F5 (trial problems 5/6, 2026-11-21): shift lifecycle events. The
  // trial's audit log contained ZERO shift records — open/close/review
  // wrote nothing. One row per event, in the same transaction as the
  // shift write, naming the real actor and the declared/counted/
  // variance figures.
  CASHIER_SHIFT_OPENED: 'CASHIER_SHIFT_OPENED',
  CASHIER_SHIFT_CLOSED: 'CASHIER_SHIFT_CLOSED',
  CASHIER_SHIFT_REVIEWED: 'CASHIER_SHIFT_REVIEWED',
  VAN_TRIP_STARTED: 'VAN_TRIP_STARTED',
  VAN_TRIP_EXPENSE: 'VAN_TRIP_EXPENSE',
  VAN_INTER_VAN_TRANSFER: 'VAN_INTER_VAN_TRANSFER',
  VAN_LOAD_ITEM_RETURNED: 'VAN_LOAD_ITEM_RETURNED',
  VAN_FIELD_COLLECTION_REVERSED: 'VAN_FIELD_COLLECTION_REVERSED',
  VAN_LATE_DISCOUNT_GRANTED: 'VAN_LATE_DISCOUNT_GRANTED',
  VAN_FIELD_RETURN_SUBMITTED: 'VAN_FIELD_RETURN_SUBMITTED',
  VAN_FIELD_RETURN_APPROVED: 'VAN_FIELD_RETURN_APPROVED',
  VAN_FIELD_RETURN_REJECTED: 'VAN_FIELD_RETURN_REJECTED',
  MANUFACTURING_UNBUILD_VARIANCE_REVIEW_REQUIRED: 'MANUFACTURING_UNBUILD_VARIANCE_REVIEW_REQUIRED',
} as const;

export type AuditEventCode = (typeof AUDIT_EVENT_CODES)[keyof typeof AUDIT_EVENT_CODES];

type AuditLogOptions = { targetTenantId?: string; eventCode?: AuditEventCode | string; idempotencyKey?: string };

@Injectable()
export class AuditService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  async log(action: string, details: string, actor: AuditActor, options?: AuditLogOptions): Promise<void> {
    await this.logWithExecutor(this.db, action, details, actor, options);
  }

  async logWithExecutor(
    executor: Kysely<Database>,
    action: string,
    details: string,
    actor: AuditActor,
    options?: AuditLogOptions,
  ): Promise<void> {
    const scope = requireTenantScope(actor as AuthContext);
    // A caller-supplied idempotency key deduplicates its own audit row:
    // the same business save replayed (double-click, two UI paths calling
    // the same POST) must not write a second identical row. The key is
    // derived from the saved payload, so a genuine correction (different
    // payload, different key) still logs. Without a key the insert is
    // unchanged — legacy NULL keys never conflict (unique indexes treat
    // NULLs as distinct).
    const idempotencyKey = options?.idempotencyKey ? String(options.idempotencyKey) : null;
    const base = {
      action,
      details,
      // Stable machine-readable discriminator. Detection logic must key off this, never off the
      // human-facing `action` text, which is free to be reworded or translated.
      event_code: options?.eventCode ?? null,
      target_tenant_id: options?.targetTenantId ?? null,
      created_by: actor.userId ?? null,
      // `created_by` is whose identity the action ran under; this is who actually took
      // it. They differ only during platform impersonation, which is exactly the case
      // that used to be invisible here (O34).
      impersonated_by: actor.impersonatedBy ?? null,
      tenant_id: scope.tenantId,
      account_id: scope.accountId,
    };
    if (idempotencyKey) {
      await executor
        .insertInto('audit_logs')
        .values({ ...base, idempotency_key: idempotencyKey })
        .onConflict((oc) => oc.columns(['tenant_id', 'idempotency_key']).doNothing())
        .execute();
    } else {
      // Keyless callers keep the exact pre-0293 insert: schemas that have
      // not run the migration (older specs, pre-migration databases) must
      // not see the new column at all.
      await executor.insertInto('audit_logs').values(base).execute();
    }
  }
}

import { sql, type Kysely, type Transaction } from '../../database/kysely';
import type { Database } from '../../database/database.types';
import type { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { AppError } from '../errors/app-error';
import { authorizeManagerSecret } from './manager-approval';

export interface AntiTheftSettings {
  requirePinForNoSale: boolean;
  enforceMandatoryReceiptPrint: boolean;
  lockWeightedManualEdit: boolean;
  requireElectronicPaymentRef: boolean;
  cartClearAlertThreshold: number;
  strictTwoStepTransfers: boolean;
  inTransitAlertHours: number;
  requireManagerForWriteOff: boolean;
  writeOffAlertThreshold: number;
  enforceBlindStockCount: boolean;
  enforceBlindPurchaseReceiving: boolean;
  blockOverdueDeliveryRep: boolean;
  defaultDeliveryCustodyCap: number;
  deliveryOverdueHours: number;
}

export const ANTI_THEFT_SETTING_KEYS = [
  'antiTheftRequirePinForNoSale',
  'antiTheftEnforceMandatoryReceiptPrint',
  'antiTheftLockWeightedManualEdit',
  'antiTheftRequireElectronicPaymentRef',
  'antiTheftCartClearAlertThreshold',
  'antiTheftStrictTwoStepTransfers',
  'antiTheftInTransitAlertHours',
  'antiTheftRequireManagerForWriteOff',
  'antiTheftWriteOffAlertThreshold',
  'antiTheftEnforceBlindStockCount',
  'antiTheftEnforceBlindPurchaseReceiving',
  'antiTheftBlockOverdueDeliveryRep',
  'antiTheftDefaultDeliveryCustodyCap',
  'antiTheftDeliveryOverdueHours',
] as const;

export const DEFAULT_ANTI_THEFT_SETTINGS: AntiTheftSettings = {
  requirePinForNoSale: false,
  enforceMandatoryReceiptPrint: false,
  lockWeightedManualEdit: false,
  requireElectronicPaymentRef: false,
  cartClearAlertThreshold: 200,
  strictTwoStepTransfers: false,
  inTransitAlertHours: 4,
  requireManagerForWriteOff: false,
  writeOffAlertThreshold: 500,
  enforceBlindStockCount: false,
  enforceBlindPurchaseReceiving: false,
  blockOverdueDeliveryRep: false,
  defaultDeliveryCustodyCap: 0,
  deliveryOverdueHours: 20,
};

function parseBool(raw: unknown, fallback = false): boolean {
  if (raw === true || raw === 'true' || raw === 1 || raw === '1') return true;
  if (raw === false || raw === 'false' || raw === 0 || raw === '0') return false;
  return fallback;
}

function parseNonNegNumber(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

export function parseAntiTheftSettingsFromMap(map: Map<string, unknown>): AntiTheftSettings {
  return {
    requirePinForNoSale: parseBool(
      map.get('antiTheftRequirePinForNoSale'),
      DEFAULT_ANTI_THEFT_SETTINGS.requirePinForNoSale,
    ),
    enforceMandatoryReceiptPrint: parseBool(
      map.get('antiTheftEnforceMandatoryReceiptPrint'),
      DEFAULT_ANTI_THEFT_SETTINGS.enforceMandatoryReceiptPrint,
    ),
    lockWeightedManualEdit: parseBool(
      map.get('antiTheftLockWeightedManualEdit'),
      DEFAULT_ANTI_THEFT_SETTINGS.lockWeightedManualEdit,
    ),
    requireElectronicPaymentRef: parseBool(
      map.get('antiTheftRequireElectronicPaymentRef'),
      DEFAULT_ANTI_THEFT_SETTINGS.requireElectronicPaymentRef,
    ),
    cartClearAlertThreshold: parseNonNegNumber(
      map.get('antiTheftCartClearAlertThreshold'),
      DEFAULT_ANTI_THEFT_SETTINGS.cartClearAlertThreshold,
    ),
    strictTwoStepTransfers: parseBool(
      map.get('antiTheftStrictTwoStepTransfers'),
      DEFAULT_ANTI_THEFT_SETTINGS.strictTwoStepTransfers,
    ),
    inTransitAlertHours: Math.max(
      0.5,
      parseNonNegNumber(map.get('antiTheftInTransitAlertHours'), DEFAULT_ANTI_THEFT_SETTINGS.inTransitAlertHours),
    ),
    requireManagerForWriteOff: parseBool(
      map.get('antiTheftRequireManagerForWriteOff'),
      DEFAULT_ANTI_THEFT_SETTINGS.requireManagerForWriteOff,
    ),
    writeOffAlertThreshold: parseNonNegNumber(
      map.get('antiTheftWriteOffAlertThreshold'),
      DEFAULT_ANTI_THEFT_SETTINGS.writeOffAlertThreshold,
    ),
    enforceBlindStockCount: parseBool(
      map.get('antiTheftEnforceBlindStockCount'),
      DEFAULT_ANTI_THEFT_SETTINGS.enforceBlindStockCount,
    ),
    enforceBlindPurchaseReceiving: parseBool(
      map.get('antiTheftEnforceBlindPurchaseReceiving'),
      DEFAULT_ANTI_THEFT_SETTINGS.enforceBlindPurchaseReceiving,
    ),
    blockOverdueDeliveryRep: parseBool(
      map.get('antiTheftBlockOverdueDeliveryRep'),
      DEFAULT_ANTI_THEFT_SETTINGS.blockOverdueDeliveryRep,
    ),
    defaultDeliveryCustodyCap: parseNonNegNumber(
      map.get('antiTheftDefaultDeliveryCustodyCap'),
      DEFAULT_ANTI_THEFT_SETTINGS.defaultDeliveryCustodyCap,
    ),
    deliveryOverdueHours: Math.max(
      1,
      parseNonNegNumber(map.get('antiTheftDeliveryOverdueHours'), DEFAULT_ANTI_THEFT_SETTINGS.deliveryOverdueHours),
    ),
  };
}

export async function loadAntiTheftSettings(
  db: Kysely<Database> | Transaction<Database>,
  tenantId: string,
): Promise<AntiTheftSettings> {
  const rows = await db
    .selectFrom('settings')
    .select(['key', 'value'])
    .where('tenant_id', '=', tenantId)
    .where('key', 'in', [...ANTI_THEFT_SETTING_KEYS])
    .execute();

  const map = new Map<string, unknown>();
  for (const row of rows) {
    try {
      map.set(row.key, JSON.parse(row.value));
    } catch {
      map.set(row.key, row.value);
    }
  }
  return parseAntiTheftSettingsFromMap(map);
}

/**
 * The unit value a write-off is measured at for the approval gate:
 * cost when positive, otherwise the retail price (a zero-cost item is
 * not worthless stock), otherwise unknown. An unknown value can never
 * prove the loss is small, so it gates like the bin quick-audit rule.
 */
export function writeOffUnitValue(
  costPrice: unknown,
  retailPrice: unknown,
): { unitValue: number; valueKnown: boolean } {
  const cost = Number(costPrice || 0);
  if (Number.isFinite(cost) && cost > 0) return { unitValue: cost, valueKnown: true };
  const retail = Number(retailPrice || 0);
  if (Number.isFinite(retail) && retail > 0) return { unitValue: retail, valueKnown: true };
  return { unitValue: 0, valueKnown: false };
}

export interface WriteOffApprovalResult {
  /** True when this loss needed manager approval (shield, threshold, or unknown value). */
  required: boolean;
  /** The approving admin's user id (the actor themself when admin), null when not required. */
  approvedById: number | null;
  approvedByName: string | null;
  /** The tenant threshold the loss was measured against. */
  threshold: number;
}

/**
 * The ONE anti-theft gate every stock write-off path passes through:
 * negative adjustment, damaged, final-issue sink, archive zeroing,
 * fashion size zeroing/reduction, and food waste. (Stock-count
 * variance, transfer-receipt shortfall, and bin quick-audit already
 * gate stricter — any variance / cumulative — and keep their rules.)
 *
 * Approval is required when ANY of these holds:
 * - the tenant enabled requireManagerForWriteOff (any amount), or
 * - the operation's total loss value reaches writeOffAlertThreshold
 *   (default 500 in tenant currency — the same default the alert and
 *   the bin-audit approval already use, so small daily write-offs by
 *   staff keep flowing while a large one never leaves unapproved by
 *   default; a tenant may lower it, and 0 means every positive loss
 *   needs approval), or
 * - INV-WRITEOFF-CUMULATIVE-APPROVAL (2026-12-30): the user's prior
 *   UNAPPROVED write-off value across ALL gate paths (negative
 *   adjustment, damaged, final-issue sink, archive/fashion zeroing,
 *   food waste) since their last manager-approved write-off, plus
 *   this operation, reaches the threshold. Slicing 499 across calls
 *   or across paths (damaged today, adjustment tomorrow) no longer
 *   walks under the gate; only a manager approval settles the
 *   accumulation, persisted as approved_by on the movement row by
 *   every caller. Same model as the bin quick-audit cumulative gate,
 *   keyed tenant+user (cross-product is the point) under a
 *   pg_advisory_xact_lock when inside a transaction. Recorded value
 *   is cost-basis total_cost, so a zero-cost item valued at retail by
 *   the gate undercounts in the prior sum (known limit; the current
 *   operation still gates at retail value). Stricter paths (bin
 *   audit, stock-count variance, transfer-receipt shortage) keep
 *   their own rules and neither feed nor settle this accumulation.
 * - the loss value cannot be established (no cost and no retail).
 *
 * Approval means an admin/super_admin actor, or the login password of
 * a named admin account verified on the server via
 * authorizeManagerSecret — the shared manager PIN identifies nobody
 * and never satisfies it, and no client-supplied flag counts. Callers
 * aggregate the WHOLE operation's loss (all items/variants/products
 * in the call) into lossValue so one call cannot slice under the
 * threshold, and the cumulative prior sum closes slicing across
 * separate calls. Callers must stamp the returned approvedById on
 * the movement row, or the accumulation never settles.
 */
export async function assertWriteOffApproval(
  db: Kysely<Database> | Transaction<Database>,
  params: {
    tenantId: string;
    auth: AuthContext;
    /** Total monetary value of stock leaving in this operation (>= 0). */
    lossValue: number;
    /** True when any quantity actually leaves, even at zero value. */
    hasLoss: boolean;
    /** False when no cost/retail value could be established. */
    valueKnown: boolean;
    managerPin?: string;
    requiredMsg: string;
    requiredCode: string;
    passwordOnlyMsg: string;
    passwordOnlyCode: string;
  },
): Promise<WriteOffApprovalResult> {
  const antiTheft = await loadAntiTheftSettings(db, params.tenantId);
  const threshold = antiTheft.writeOffAlertThreshold;
  const lossValue = Number.isFinite(params.lossValue) && params.lossValue > 0 ? params.lossValue : 0;
  let priorUnapprovedValue = 0;
  let required =
    params.hasLoss && (antiTheft.requireManagerForWriteOff || !params.valueKnown || lossValue >= threshold);
  if (params.hasLoss && !required) {
    // Cumulative leg: only decides the not-yet-required case. The
    // advisory lock serializes same tenant+user write-offs inside a
    // transaction so concurrent slices cannot both read the same
    // prior sum; a non-transaction caller (bulk-archive pre-gate)
    // still gets the sum, and its per-product toggles re-gate inside
    // their own transactions under the lock.
    const userId = Number(params.auth?.userId || 0);
    if (userId > 0) {
      if ((db as { isTransaction?: boolean }).isTransaction === true) {
        await sql`select pg_advisory_xact_lock(hashtext(${`write_off:${params.tenantId}:${userId}`}))`.execute(db);
      }
      const prior = await sql<{ prior_value: string | number | null }>`
        select coalesce(sum(coalesce(total_cost, abs(qty * coalesce(unit_cost, 0)))), 0) as prior_value
        from stock_movements
        where stock_movements.tenant_id = ${params.tenantId}
          and created_by = ${userId}
          and qty < 0
          and (
            (reference_type = 'inventory_adjustment' and movement_type in ('adjust', 'deduct'))
            or (movement_type = 'damaged' and reference_type in ('damaged_stock', 'food_waste'))
            or (movement_type = 'transfer_final_issue' and reference_type = 'transfer')
          )
          and (to_jsonb(stock_movements)->>'approved_by') is null
          and id > coalesce((
            select max(id) from stock_movements
            where stock_movements.tenant_id = ${params.tenantId}
              and created_by = ${userId}
              and qty < 0
              and (
                (reference_type = 'inventory_adjustment' and movement_type in ('adjust', 'deduct'))
                or (movement_type = 'damaged' and reference_type in ('damaged_stock', 'food_waste'))
                or (movement_type = 'transfer_final_issue' and reference_type = 'transfer')
              )
              and (to_jsonb(stock_movements)->>'approved_by') is not null
          ), 0)
      `.execute(db);
      priorUnapprovedValue = Number(prior.rows[0]?.prior_value || 0);
      if (priorUnapprovedValue + lossValue >= threshold) required = true;
    }
  }
  if (!required) return { required: false, approvedById: null, approvedByName: null, threshold };
  const role = String(params.auth?.role || '').trim();
  if (role === 'admin' || role === 'super_admin') {
    return {
      required: true,
      approvedById: Number(params.auth.userId || 0) || null,
      approvedByName: String(params.auth.username || '') || null,
      threshold,
    };
  }
  const secret = String(params.managerPin || '').trim();
  if (!secret) {
    throw new AppError(
      `${params.requiredMsg} (قيمة الخصم ${lossValue}${priorUnapprovedValue > 0 ? ` + خصومات سابقة غير معتمدة ${priorUnapprovedValue}` : ''}، حد الاعتماد ${threshold})`,
      params.requiredCode,
      403,
    );
  }
  const approval = await authorizeManagerSecret(db, params.auth, secret);
  if (approval.mode !== 'account' || !approval.authorizedById) {
    throw new AppError(params.passwordOnlyMsg, params.passwordOnlyCode, 403);
  }
  return {
    required: true,
    approvedById: approval.authorizedById,
    approvedByName: approval.authorizedByName,
    threshold,
  };
}

/**
 * Legacy role-only check. Do NOT use it for a write-off path: it has
 * no amount, so under the default settings it lets any value leave
 * unapproved. Every write-off goes through assertWriteOffApproval.
 */
export async function assertWriteOffAllowedForNonAdmin(
  db: Kysely<Database> | Transaction<Database>,
  tenantId: string,
  actor: { role?: string },
): Promise<void> {
  const role = String(actor?.role || '').trim();
  if (role === 'admin' || role === 'super_admin' || role === 'manager') return;
  const antiTheft = await loadAntiTheftSettings(db, tenantId);
  if (antiTheft.requireManagerForWriteOff) {
    throw new AppError(
      'تسجيل الهالك أو تصفير المخزون يتطلب صلاحية الإدارة أو المدير (درع منع السرقة مفعّل).',
      'WRITE_OFF_MANAGER_APPROVAL_REQUIRED',
      403,
    );
  }
}

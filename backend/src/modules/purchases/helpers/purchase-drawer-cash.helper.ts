import { sql, type Transaction } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../common/errors/app-error';
import {
  lockOwnOpenShift,
  resolveDrawerCashLink,
  resolveDrawerCashRestoreShift,
  type DrawerCashActor,
} from '../../../common/utils/drawer-cash-link.util';
import {
  assertCashDrawerSufficientForPayout,
  type SupplierCashSource,
} from '../../../common/utils/cash-drawer-payout.util';
import type { CashDrawerBalancePort } from '../../../common/utils/cash-drawer-balance.port';
import { requireMainTreasuryAccountId } from '../../../common/utils/main-treasury-account.util';

/*
 * INV-DRAWER-DOCUMENT-CASH-LINK for cash purchases: which drawer (or the
 * main treasury) a purchase's cash leaves, and where it returns on
 * cancel/edit. The treasury row keeps reference_type 'purchase' and
 * carries the shift link.
 */

type Trx = Transaction<Database>;

/** Where one purchase cash row moves. */
export interface PurchaseCashLeg {
  cashSource: SupplierCashSource | null;
  cashierShiftId: number | null;
  /** Set for main treasury only: the 1111 account, matching the journal. */
  chartAccountId?: number;
}

const UNLINKED: PurchaseCashLeg = { cashSource: null, cashierShiftId: null };

function actorOf(auth: AuthContext): DrawerCashActor {
  return { tenantId: requireTenantScope(auth).tenantId, userId: auth.userId, role: String(auth.role) };
}

/** Harnesses without a drawer service or an explicit source have no drawer to consult. */
function usesDrawer(auth: AuthContext, requested: unknown, drawer?: CashDrawerBalancePort): boolean {
  return Boolean(drawer || requested || auth.role === 'cashier');
}

/** Take the own-shift row lock before any stock lock (stable lock order). */
export async function prelockPurchaseDrawer(
  trx: Trx,
  auth: AuthContext,
  requested: SupplierCashSource | null | undefined,
  drawer?: CashDrawerBalancePort,
): Promise<void> {
  if (requested === 'main_treasury' || !usesDrawer(auth, requested, drawer)) return;
  await lockOwnOpenShift(trx, actorOf(auth));
}

async function assertShiftScope(
  trx: Trx,
  tenantId: string,
  shiftId: number,
  scope: { branchId: number | null; locationId: number | null },
): Promise<void> {
  const shift = await trx
    .selectFrom('cashier_shifts')
    .select([
      sql<string | null>`to_jsonb(cashier_shifts)->>'branch_id'`.as('branch_id'),
      sql<string | null>`to_jsonb(cashier_shifts)->>'location_id'`.as('location_id'),
    ])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', shiftId)
    .executeTakeFirst();
  if (scope.branchId && shift?.branch_id && scope.branchId !== Number(shift.branch_id)) {
    throw new AppError('فرع فاتورة الشراء لا يطابق فرع الوردية المفتوحة الحالية', 'DRAWER_BRANCH_MISMATCH', 400);
  }
  if (scope.locationId && shift?.location_id && scope.locationId !== Number(shift.location_id)) {
    throw new AppError('موقع فاتورة الشراء لا يطابق موقع الوردية المفتوحة الحالية', 'DRAWER_BRANCH_MISMATCH', 400);
  }
}

export interface PurchaseCashPayment {
  auth: AuthContext;
  amount: number;
  digits: 2 | 3;
  requestedCashSource?: SupplierCashSource | null;
  branchId: number | null;
  locationId: number | null;
  drawer?: CashDrawerBalancePort;
}

/** Resolve a cash purchase payment (create, receive, credit -> cash edit). */
export async function resolvePurchaseCashLeg(trx: Trx, p: PurchaseCashPayment): Promise<PurchaseCashLeg> {
  if (!usesDrawer(p.auth, p.requestedCashSource, p.drawer)) return UNLINKED;
  const actor = actorOf(p.auth);
  const drawer = p.drawer;
  const link = await resolveDrawerCashLink(trx, {
    actor,
    direction: 'out',
    amount: p.amount,
    digits: p.digits,
    requestedCashSource: p.requestedCashSource,
    computeExpectedCash: drawer ? (shiftId) => drawer.computeShiftExpectedCash(shiftId, p.auth, trx) : undefined,
  });
  if (link.cashierShiftId) await assertShiftScope(trx, actor.tenantId, link.cashierShiftId, p);
  if (link.cashSource !== 'main_treasury') return link;
  const safeId = await requireMainTreasuryAccountId(trx, actor.tenantId);
  return { ...link, chartAccountId: safeId };
}

export interface PurchaseForCashRestore {
  id: number | string;
  cash_source?: string | null;
}

/**
 * Where a cash purchase's money returns on cancel/edit: the drawer that
 * holds its latest cash-out row (the original shift while open, else the
 * caller's), the main treasury, or unlinked for legacy rows.
 */
export async function resolvePurchaseCashRestore(
  trx: Trx,
  auth: AuthContext,
  purchase: PurchaseForCashRestore,
): Promise<PurchaseCashLeg> {
  const actor = actorOf(auth);
  if (purchase.cash_source === 'main_treasury') {
    if (actor.role === 'cashier') {
      throw new AppError(
        'التعامل مع الخزينة الرئيسية متاح للإدارة أو المدير فقط؛ استخدم درج ورديتك المفتوحة.',
        'MAIN_TREASURY_PAYOUT_FORBIDDEN',
        403,
      );
    }
    const safeId = await requireMainTreasuryAccountId(trx, actor.tenantId);
    return { cashSource: 'main_treasury', cashierShiftId: null, chartAccountId: safeId };
  }
  const paid = await sql<{ shift_id: string | null }>`
    select to_jsonb(tt)->>'cashier_shift_id' as shift_id
    from treasury_transactions tt
    where tt.tenant_id = ${actor.tenantId} and tt.reference_type = 'purchase' and tt.reference_id = ${Number(purchase.id)}
      and tt.txn_type in ('purchase', 'purchase_edit_apply')
    order by tt.id desc
    limit 1
  `.execute(trx);
  const originalShiftId = Number(paid.rows[0]?.shift_id || 0);
  if (!(originalShiftId > 0)) return UNLINKED;
  const cashierShiftId = await resolveDrawerCashRestoreShift(trx, { actor, originalShiftId });
  return { cashSource: 'cash_drawer', cashierShiftId };
}

/**
 * The apply leg of an edit that keeps the original source: same drawer
 * the restore leg just refilled (so the edit nets on one drawer), checked
 * AFTER that refill; main treasury and unlinked rows stay as they were.
 */
export async function resolvePurchaseCashReapply(
  trx: Trx,
  restore: PurchaseCashLeg,
  p: PurchaseCashPayment,
): Promise<PurchaseCashLeg> {
  if (p.requestedCashSource) return resolvePurchaseCashLeg(trx, p);
  if (restore.cashSource === 'main_treasury' && p.auth.role === 'cashier') return resolvePurchaseCashLeg(trx, p);
  if (!restore.cashierShiftId) return restore;
  const actor = actorOf(p.auth);
  await assertShiftScope(trx, actor.tenantId, restore.cashierShiftId, p);
  if (p.drawer) {
    assertCashDrawerSufficientForPayout({
      amount: p.amount,
      expectedCash: await p.drawer.computeShiftExpectedCash(restore.cashierShiftId, p.auth, trx),
      digits: p.digits,
      blindBalance: actor.role === 'cashier',
    });
  }
  return restore;
}

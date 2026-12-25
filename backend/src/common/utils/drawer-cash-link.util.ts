import type { Transaction } from '../../database/kysely';
import type { Database } from '../../database/database.types';
import { AppError } from '../errors/app-error';
import {
  assertCashDrawerSufficientForPayout,
  resolveSupplierCashSource,
  type SupplierCashSource,
} from './cash-drawer-payout.util';

/**
 * INV-DRAWER-DOCUMENT-CASH-LINK — the one contract that tells drawer
 * cash from main-treasury cash.
 *
 * A document cash leg counts in a shift's expected_cash through exactly
 * ONE channel:
 *  1. Table-counted sources (sale_payments, services, customer_payments,
 *     supplier_payments, expenses) are summed from their own table. Their
 *     treasury rows must NEVER carry cashier_shift_id.
 *  2. Shift-referenced rows (reference_type = 'cashier_shift').
 *  3. Document-linked rows (DRAWER_LINKED_REFERENCE_TYPES): they keep their
 *     own document reference and carry treasury_transactions.cashier_shift_id.
 * The treasury writer refuses a link on any other reference type, so a leg
 * can never be counted twice.
 */
export const DRAWER_LINKED_REFERENCE_TYPES: ReadonlySet<string> = new Set([
  'purchase',
  'maintenance_ticket',
  'maintenance_advance_refund',
  'pharmacy_prescription',
  'pharmacy_clinical_service',
  'trade_in',
]);

type Trx = Transaction<Database>;

export interface LockedOpenShift {
  id: number;
  branchId: number | null;
  locationId: number | null;
}

export interface DrawerCashActor {
  tenantId: string;
  userId: number;
  role: string;
}

export interface DrawerCashLink {
  cashSource: SupplierCashSource | null;
  cashierShiftId: number | null;
}

const toId = (value: unknown): number | null => (Number(value || 0) > 0 ? Number(value) : null);

/** Lock one shift row and return it only while it is still open. */
async function lockShiftIfOpen(trx: Trx, tenantId: string, shiftId: number): Promise<LockedOpenShift | null> {
  const row = await trx
    .selectFrom('cashier_shifts')
    .select(['id', 'branch_id', 'location_id'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', shiftId)
    .where('status', '=', 'open')
    .forUpdate()
    .executeTakeFirst();
  return row ? { id: Number(row.id), branchId: toId(row.branch_id), locationId: toId(row.location_id) } : null;
}

/**
 * Lock the user's own open shift FOR UPDATE before any cash is written on
 * it. Returns null when the user has no open shift. When a shift was open
 * but a concurrent close won the row lock, it throws instead of returning
 * null: the caller must not fall through to "no shift" and write cash the
 * close has already missed.
 */
export async function lockOwnOpenShift(
  trx: Trx,
  params: { tenantId: string; userId: number },
): Promise<LockedOpenShift | null> {
  const candidate = await trx
    .selectFrom('cashier_shifts')
    .select(['id'])
    .where('tenant_id', '=', params.tenantId)
    .where('opened_by', '=', params.userId)
    .where('status', '=', 'open')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (!candidate?.id) return null;
  const locked = await lockShiftIfOpen(trx, params.tenantId, Number(candidate.id));
  if (!locked) {
    throw new AppError(
      'أُغلقت الوردية أثناء تنفيذ العملية؛ أعد المحاولة بعد فتح وردية.',
      'SHIFT_CLOSED_CONCURRENTLY',
      409,
    );
  }
  return locked;
}

/**
 * Resolve where a document's cash physically moves. 'in' = cash received,
 * 'out' = cash paid. An outflow from the drawer is refused when the live
 * expected cash does not cover it.
 */
export async function resolveDrawerCashLink(
  trx: Trx,
  params: {
    actor: DrawerCashActor;
    direction: 'in' | 'out';
    amount: number;
    digits: 2 | 3;
    requestedCashSource?: SupplierCashSource | null;
    computeExpectedCash?: (shiftId: number) => Promise<number>;
  },
): Promise<DrawerCashLink> {
  const { actor, direction } = params;
  const isCashier = actor.role === 'cashier';
  if (params.requestedCashSource === 'main_treasury') {
    if (isCashier) {
      throw new AppError(
        'التعامل مع الخزينة الرئيسية متاح للإدارة أو المدير فقط؛ استخدم درج ورديتك المفتوحة.',
        'MAIN_TREASURY_PAYOUT_FORBIDDEN',
        403,
      );
    }
    return { cashSource: 'main_treasury', cashierShiftId: null };
  }

  const shift = await lockOwnOpenShift(trx, actor);
  if (!shift && isCashier && direction === 'out') {
    throw new AppError('يجب فتح وردية كاشير أولاً قبل صرف أي نقدية.', 'OPEN_SHIFT_REQUIRED', 400);
  }
  const { cashSource } = resolveSupplierCashSource({
    paymentChannel: 'cash',
    requestedCashSource: params.requestedCashSource,
    hasOpenShift: shift != null,
  });
  if (!shift) return { cashSource, cashierShiftId: null };

  if (direction === 'out' && params.computeExpectedCash) {
    assertCashDrawerSufficientForPayout({
      amount: params.amount,
      expectedCash: await params.computeExpectedCash(shift.id),
      digits: params.digits,
      blindBalance: isCashier,
    });
  }
  return { cashSource: 'cash_drawer', cashierShiftId: shift.id };
}

/**
 * Where a drawer-paid document's cash returns when it is cancelled or
 * edited: the original shift while it is still open, otherwise the
 * caller's own open shift. A closed shift is never touched. An admin with
 * no open shift gets null (unlinked row), exactly as a cancelled cash sale
 * does (INV-CROSS-SHIFT-CANCEL-CASH-ATTRIBUTION).
 */
export async function resolveDrawerCashRestoreShift(
  trx: Trx,
  params: { actor: DrawerCashActor; originalShiftId: number },
): Promise<number | null> {
  const original = await lockShiftIfOpen(trx, params.actor.tenantId, params.originalShiftId);
  if (original) return original.id;
  const own = await lockOwnOpenShift(trx, params.actor);
  if (own) return own.id;
  if (['admin', 'super_admin'].includes(params.actor.role)) return null;
  throw new AppError(
    'أُغلقت الوردية التي دُفع منها المبلغ؛ افتح وردية لاستلام النقدية المرتجعة أولاً.',
    'OPEN_SHIFT_REQUIRED',
    400,
  );
}

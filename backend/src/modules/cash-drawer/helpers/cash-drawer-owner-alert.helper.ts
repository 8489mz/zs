import type { Kysely, Transaction } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import type { OwnerAlertPort, ShiftCloseElectronicVariance } from '../../../common/utils/owner-alert.port';
type BookMoneyDigits = 2 | 3;
import type { BlindCloseReconciliation } from './cash-drawer.helper';
import type {
  BlindCloseMetadata,
  ShiftRow,
  ShiftSalesBreakdown,
  ShiftSaleReturnTotals,
  ShiftServiceBreakdown,
} from '../cash-drawer.types';
import type { ShiftCustomerCollectionsByChannel } from './shift-customer-collections.helper';
import type { ShiftDiscountSummary } from './shift-discount-summary.helper';

export interface ShiftOwnerAlertHelperDeps {
  ownerAlerts?: OwnerAlertPort;
  toBookMoney: (value: unknown, digits: BookMoneyDigits) => number;
  computeShiftDiscountSummary: (
    shift: ShiftRow,
    auth: AuthContext,
    queryable?: Kysely<Database>,
    digits?: BookMoneyDigits,
  ) => Promise<ShiftDiscountSummary>;
  computeShiftSalesBreakdown: (
    shift: ShiftRow,
    auth: AuthContext,
    queryable?: Kysely<Database>,
    digits?: BookMoneyDigits,
  ) => Promise<ShiftSalesBreakdown>;
  computeShiftServiceBreakdown: (
    shift: ShiftRow,
    auth: AuthContext,
    queryable?: Kysely<Database>,
    digits?: BookMoneyDigits,
  ) => Promise<ShiftServiceBreakdown>;
  computeShiftSaleReturnTotals: (
    shift: ShiftRow,
    auth: AuthContext,
    queryable?: Kysely<Database>,
    digits?: BookMoneyDigits,
  ) => Promise<ShiftSaleReturnTotals>;
  computeShiftCustomerCollectionsByChannel: (
    shift: ShiftRow,
    auth: AuthContext,
    queryable?: Kysely<Database>,
    digits?: BookMoneyDigits,
  ) => Promise<ShiftCustomerCollectionsByChannel>;
}

export async function emitShiftCloseOwnerAlertsInTrx(
  deps: ShiftOwnerAlertHelperDeps,
  trx: Transaction<Database>,
  params: {
    tenantId: string;
    accountId: string;
    shift: ShiftRow;
    stage: 'closed_direct' | 'pending_review' | 'review_approved';
    auth: AuthContext;
    expectedCash: number;
    countedCash: number;
    cashVariance: number;
    digits: BookMoneyDigits;
    occurredAt: Date;
    closeNote?: string | null;
    overrideStamps?: string[];
    blindCloseMeta?: BlindCloseMetadata | null;
    reconciliation?: BlindCloseReconciliation | null;
    precomputedSales?: ShiftSalesBreakdown;
    precomputedServices?: ShiftServiceBreakdown;
    precomputedReturns?: ShiftSaleReturnTotals;
    precomputedCollections?: ShiftCustomerCollectionsByChannel;
  },
): Promise<void> {
  if (!deps.ownerAlerts) return;
  const queryable = trx as unknown as Kysely<Database>;
  const shiftForCompute = { ...params.shift, closed_at: params.occurredAt.toISOString() } as ShiftRow;

  const [sales, services, returns, collections, discountSummary, openerRow, branchRow] = await Promise.all([
    params.precomputedSales
      ? Promise.resolve(params.precomputedSales)
      : deps.computeShiftSalesBreakdown(shiftForCompute, params.auth, queryable, params.digits),
    params.precomputedServices
      ? Promise.resolve(params.precomputedServices)
      : deps.computeShiftServiceBreakdown(shiftForCompute, params.auth, queryable, params.digits),
    params.precomputedReturns
      ? Promise.resolve(params.precomputedReturns)
      : deps.computeShiftSaleReturnTotals(shiftForCompute, params.auth, queryable, params.digits),
    params.precomputedCollections
      ? Promise.resolve(params.precomputedCollections)
      : deps.computeShiftCustomerCollectionsByChannel(shiftForCompute, params.auth, queryable, params.digits),
    deps.computeShiftDiscountSummary(shiftForCompute, params.auth, queryable, params.digits),
    trx
      .selectFrom('users')
      .select(['username'])
      .where('id', '=', Number(params.shift.opened_by || 0))
      .where('tenant_id', '=', params.tenantId)
      .executeTakeFirst()
      .catch(() => undefined),
    params.shift.branch_id
      ? trx
          .selectFrom('branches')
          .select(['name'])
          .where('id', '=', Number(params.shift.branch_id))
          .where('tenant_id', '=', params.tenantId)
          .executeTakeFirst()
          .catch(() => undefined)
      : Promise.resolve(undefined),
  ]);

  let electronicVariance: ShiftCloseElectronicVariance = {
    cardDelta: 0,
    walletDelta: 0,
    instapayDelta: 0,
    totalElectronicDelta: 0,
  };

  if (params.reconciliation) {
    const cardDelta = deps.toBookMoney(params.reconciliation.card.delta, params.digits);
    const walletDelta = deps.toBookMoney(params.reconciliation.wallet.delta, params.digits);
    const instapayDelta = deps.toBookMoney(params.reconciliation.instapay.delta, params.digits);
    electronicVariance = {
      cardDelta,
      walletDelta,
      instapayDelta,
      totalElectronicDelta: deps.toBookMoney(cardDelta + walletDelta + instapayDelta, params.digits),
    };
  } else if (params.blindCloseMeta?.declared) {
    const computedCard =
      sales.cardSalesTotal + services.serviceCardTotal - returns.saleReturnCardRefundTotal + collections.card;
    const computedWallet = sales.walletSalesTotal + collections.wallet;
    const computedInstapay = sales.instapaySalesTotal + collections.instapay;
    const cardDelta = deps.toBookMoney(
      Number(params.blindCloseMeta.declared.cardTotal || 0) - computedCard,
      params.digits,
    );
    const walletDelta = deps.toBookMoney(
      Number(params.blindCloseMeta.declared.walletTotal || 0) - computedWallet,
      params.digits,
    );
    const instapayDelta = deps.toBookMoney(
      Number(params.blindCloseMeta.declared.instapayTotal || 0) - computedInstapay,
      params.digits,
    );
    electronicVariance = {
      cardDelta,
      walletDelta,
      instapayDelta,
      totalElectronicDelta: deps.toBookMoney(cardDelta + walletDelta + instapayDelta, params.digits),
    };
  }

  const totalCombinedVariance = deps.toBookMoney(
    params.cashVariance + electronicVariance.totalElectronicDelta,
    params.digits,
  );
  const returnsTotal = deps.toBookMoney(returns.saleReturnTotal, params.digits);

  await deps.ownerAlerts.enqueueShiftCloseAndShortage(trx, {
    tenantId: params.tenantId,
    accountId: params.accountId,
    shiftId: Number(params.shift.id),
    docNo: String(params.shift.doc_no || `SHIFT-${params.shift.id}`),
    stage: params.stage,
    openerUserId: Number(params.shift.opened_by || params.auth.userId),
    openerName: String(openerRow?.username || params.auth.username || `مستخدم #${params.shift.opened_by}`),
    closerName: params.auth.username,
    reviewerName: params.stage === 'review_approved' ? params.auth.username : null,
    branchName: branchRow?.name ? String(branchRow.name) : null,
    expectedCash: params.expectedCash,
    countedCash: params.countedCash,
    cashVariance: params.cashVariance,
    electronicVariance,
    totalCombinedVariance,
    cashSalesTotal: sales.cashSalesTotal,
    cardSalesTotal: sales.cardSalesTotal,
    walletSalesTotal: sales.walletSalesTotal,
    instapaySalesTotal: sales.instapaySalesTotal,
    creditSalesTotal: sales.creditSalesTotal,
    returnsTotal,
    grossSalesBeforeDiscount: discountSummary.grossSalesTotal,
    shiftDiscountTotal: discountSummary.discountTotal,
    shiftDiscountPct: discountSummary.discountPercent,
    closeNote: params.closeNote,
    overrideStamps: params.overrideStamps,
    moneyDigits: params.digits,
    occurredAt: params.occurredAt,
  });
}

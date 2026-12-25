import { sql } from '../../../../database/kysely';

/*
 * Loyalty reconciliation on sale edit (ZS-078). The stored discount already
 * contains the redemption discount and the edit resends it, so for the same
 * customer points move only in proportion to what the edit actually removed.
 */

export type EditLoyaltyParams = {
  tenantId: string;
  accountId: string;
  saleId: number;
  oldCustomerId: number;
  newCustomerId: number;
  oldDiscount: number;
  newDiscount: number;
  oldTotal: number;
  newTotal: number;
  /** Points rounding (2dp) is supplied by the caller. */
  roundClawedBalance: (points: number) => number;
  roundRefundedBalance: (points: number) => number;
};

function removedShare(before: number, after: number): number {
  if (!(before > 0)) return 0;
  return Math.min(1, Math.max(0, (before - after) / before));
}

async function movePoints(
  trx: any,
  params: EditLoyaltyParams,
  delta: number,
  actionType: 'edit_clawback' | 'edit_refund',
  notes: string,
): Promise<void> {
  const { tenantId, accountId, saleId, oldCustomerId } = params;
  // The customer row is already locked by the edit transaction.
  const customer = await trx
    .selectFrom('customers')
    .select(['loyalty_points'])
    .where('id', '=', oldCustomerId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  const next = Number(customer?.loyalty_points || 0) + delta;
  const balanceAfter = delta < 0 ? params.roundClawedBalance(next) : params.roundRefundedBalance(next);
  await trx
    .updateTable('customers')
    .set({ loyalty_points: balanceAfter, updated_at: sql`NOW()` })
    .where('id', '=', oldCustomerId)
    .where('tenant_id', '=', tenantId)
    .execute();
  await trx
    .insertInto('customer_loyalty_logs')
    .values({
      tenant_id: tenantId,
      account_id: accountId,
      customer_id: oldCustomerId,
      points_change: delta,
      balance_after: balanceAfter,
      action_type: actionType,
      sale_id: saleId,
      notes,
      created_at: sql`NOW()`,
    })
    .execute();
}

async function originalPoints(trx: any, params: EditLoyaltyParams, actionType: 'earn' | 'redeem'): Promise<number> {
  const row = await trx
    .selectFrom('customer_loyalty_logs')
    .select(['points_change'])
    .where('sale_id', '=', params.saleId)
    .where('action_type', '=', actionType)
    .where('tenant_id', '=', params.tenantId)
    .executeTakeFirst();
  return Number(row?.points_change || 0);
}

async function alreadyReversed(trx: any, params: EditLoyaltyParams, actionTypes: string[]): Promise<number> {
  const row = await trx
    .selectFrom('customer_loyalty_logs')
    .select(sql<number>`COALESCE(SUM(ABS(points_change)), 0)`.as('total'))
    .where('sale_id', '=', params.saleId)
    .where('action_type', 'in', actionTypes)
    .where('tenant_id', '=', params.tenantId)
    .executeTakeFirst();
  return Number(row?.total || 0);
}

export async function reconcileEditLoyalty(trx: any, params: EditLoyaltyParams): Promise<void> {
  if (!params.oldCustomerId) return;
  const customerChanged = params.oldCustomerId !== params.newCustomerId;
  const clawShare = customerChanged ? 1 : removedShare(params.oldTotal, params.newTotal);
  const refundShare = customerChanged ? 1 : removedShare(params.oldDiscount, params.newDiscount);
  const points = params.roundRefundedBalance;

  const earned = await originalPoints(trx, params, 'earn');
  if (earned > 0 && clawShare > 0) {
    const clawed = await alreadyReversed(trx, params, ['return_clawback', 'cancel_clawback', 'edit_clawback']);
    const delta = points(Math.max(0, Math.min(earned * clawShare, earned - clawed)));
    if (delta > 0) {
      const notes = `عكس ${delta} نقطة ولاء مكتسبة بسبب تعديل الفاتورة S-${params.saleId}`;
      await movePoints(trx, params, -delta, 'edit_clawback', notes);
    }
  }

  const redeemed = Math.max(0, -(await originalPoints(trx, params, 'redeem')));
  if (redeemed > 0 && refundShare > 0) {
    const refunded = await alreadyReversed(trx, params, ['return_refund', 'cancel_refund', 'edit_refund']);
    const delta = points(Math.max(0, Math.min(redeemed * refundShare, redeemed - refunded)));
    if (delta > 0) {
      const notes = `رد ${delta} نقطة ولاء مستبدلة سابقاً بسبب تعديل الفاتورة S-${params.saleId}`;
      await movePoints(trx, params, delta, 'edit_refund', notes);
    }
  }
}

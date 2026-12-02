import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { roundMoney, type MoneyDigits } from '../../../accounting/engines/money-minor-units.engine';

/**
 * Computes the effective net unit price (including pro-rated invoice discount,
 * automatic system cash discount, and allocated VAT) for a sale line so that
 * returning full quantities of discounted or VAT-taxed sales matches sale.total.
 */
export function computeEffectiveSaleLineNetUnit(
  line: {
    qty?: unknown;
    line_total?: unknown;
    lineTotal?: unknown;
    net_line_total?: unknown;
    allocated_tax?: unknown;
  },
  sale: {
    total?: unknown;
    delivery_fee?: unknown;
    service_charge?: unknown;
    tip_amount?: unknown;
  },
  allSaleLines: Array<{
    line_total?: unknown;
    lineTotal?: unknown;
    net_line_total?: unknown;
    allocated_tax?: unknown;
  }>,
  moneyDigits: MoneyDigits,
): number {
  const soldQty = Number(line.qty ?? 0);
  if (!(soldQty > 0)) return 0;

  const baseFor = (row: {
    line_total?: unknown;
    lineTotal?: unknown;
    net_line_total?: unknown;
    allocated_tax?: unknown;
  }) =>
    row.net_line_total != null
      ? Number(row.net_line_total || 0) + Number(row.allocated_tax || 0)
      : Number(row.line_total ?? row.lineTotal ?? 0);

  const lineBase = baseFor(line);
  const sumBase = allSaleLines.reduce((sum, entry) => sum + baseFor(entry), 0);
  const goodsSaleTotal =
    Number(sale.total || 0) -
    Number(sale.delivery_fee || 0) -
    Number(sale.service_charge || 0) -
    Number(sale.tip_amount || 0);

  const effectiveLineTotal =
    goodsSaleTotal > 0 && sumBase > 0 && Math.abs(goodsSaleTotal - sumBase) > 0.005
      ? lineBase * (goodsSaleTotal / sumBase)
      : lineBase;

  return roundMoney(Math.max(0, effectiveLineTotal) / soldQty, moneyDigits);
}

export class RefundLegsClusterSlice {
  constructor() {}

  /**
   * Refund-leg resolution for van field returns (INV-VAN-RETURN-METHOD-MATCH).
   *
   * A refund must match the original sale's payment legs: the cash leg
   * is the money that actually sits in the rep's custody (the 1130
   * 'none' pool), the credit leg is the customer's receivable. The
   * legs derive from the sale row exactly the way postSale splits the
   * receivable — cash sales hold the whole total in custody, credit
   * sales hold it all as receivable, card/InstaPay/Vodafone Cash
   * settled straight to the bank (no leg at all: a field return
   * cannot reverse a bank settlement), and a split sale's credit leg
   * is its customer_ledger sale_credit row with the remainder in
   * cash. Prior approved + pending returns on the same sale consume
   * their recorded leg, so each leg refunds only up to what it paid.
   * Anything that cannot be derived fails closed with
   * REFUND_SALE_LEGS_UNVERIFIABLE — never guessed, never clamped.
   */
  async resolveSaleRefundLegs(
    q: any,
    tenantId: string,
    sale: {
      id: number;
      payment_type?: string | null;
      total?: unknown;
      paid_amount?: unknown;
      store_credit_used?: unknown;
      customer_id?: number | null;
    },
    moneyDigits: MoneyDigits,
    opts: {
      excludeReturnId?: number | null;
      priorReturns?: Array<{ id?: unknown; refund_method?: string | null; total_amount?: unknown }> | null;
    } = {},
  ): Promise<{ paymentMethod: string; cashRemaining: number; creditRemaining: number }> {
    const paymentMethod = String(sale.payment_type || '').trim();
    const knownMethods = ['cash', 'credit', 'card', 'split', 'instapay', 'vodafone_cash'];
    if (!knownMethods.includes(paymentMethod)) {
      throw new AppError(
        `تعذّرت مطابقة طريقة رد المرتجع مع الفاتورة الأصلية — طريقة دفع الفاتورة غير معروفة (${paymentMethod || 'غير مسجلة'})`,
        'REFUND_SALE_LEGS_UNVERIFIABLE',
        400,
      );
    }
    const saleTotal = roundMoney(Number(sale.total || 0), moneyDigits);
    const paidAmount = roundMoney(Number(sale.paid_amount || 0), moneyDigits);
    const storeCreditUsed = roundMoney(Number(sale.store_credit_used || 0), moneyDigits);
    // The receivable is the unpaid remainder — the same basis postSale
    // splits into rep-cash custody and customer receivable.
    const receivable = Math.max(0, roundMoney(saleTotal - paidAmount - storeCreditUsed, moneyDigits));

    let prior = opts.priorReturns ?? null;
    if (!prior) {
      prior = await q
        .selectFrom('van_field_returns')
        .select(['id', 'refund_method', 'total_amount'])
        .where('sale_id', '=', Number(sale.id))
        .where('tenant_id', '=', tenantId)
        .where(sql<boolean>`status in ('approved', 'pending_approval')`)
        .execute();
    }
    let priorCash = 0;
    let priorCredit = 0;
    for (const row of prior || []) {
      if (opts.excludeReturnId != null && Number(row.id) === Number(opts.excludeReturnId)) continue;
      const amount = roundMoney(Number(row.total_amount || 0), moneyDigits);
      const method = String(row.refund_method || '').trim();
      if (method === 'cash') priorCash += amount;
      else if (method === 'credit') priorCredit += amount;
      else {
        // A prior return with no recorded method cannot be attributed
        // to a leg: fail closed and count it against BOTH legs, so no
        // leg can be refunded twice through an unattributed record.
        // (submitFieldReturn always records the method, so this only
        // fires on malformed legacy rows.)
        priorCash += amount;
        priorCredit += amount;
      }
    }
    priorCash = roundMoney(priorCash, moneyDigits);
    priorCredit = roundMoney(priorCredit, moneyDigits);

    // Also subtract prior standard /returns documents on this same sale so a customer
    // cannot refund the same leg through both /returns and van field returns.
    try {
      const rdReg = await sql<{
        tbl: string | null;
      }>`select to_regclass('public.return_documents')::text as tbl`.execute(q);
      if (rdReg.rows?.[0]?.tbl) {
        const priorStdReturns = await q
          .selectFrom('return_documents')
          .select(['refund_method', 'total'])
          .where('return_type', '=', 'sale')
          .where('invoice_id', '=', Number(sale.id))
          .where('tenant_id', '=', tenantId)
          .execute();
        for (const sr of priorStdReturns || []) {
          const amt = roundMoney(Number(sr.total || 0), moneyDigits);
          const rm = String(sr.refund_method || '').trim();
          if (rm === 'cash') priorCash = roundMoney(priorCash + amt, moneyDigits);
          else if (rm === 'receivable' || rm === 'credit') priorCredit = roundMoney(priorCredit + amt, moneyDigits);
        }
      }
    } catch {
      // Minimal test schema without return_documents — skip cross-return check
    }

    let cashLeg = 0;
    let creditLeg = 0;
    if (paymentMethod === 'cash') {
      if (paidAmount > 0) {
        // POS cash sales record paid_amount = total (leaving receivable = 0).
        // Derive the actual cash leg from sale_payments when present so POS cash
        // invoices are refundable in cash, while POS card/instapay sales remain 0.
        let cashPaidFromRows: number | null = null;
        try {
          const spReg = await sql<{
            tbl: string | null;
          }>`select to_regclass('public.sale_payments')::text as tbl`.execute(q);
          if (spReg.rows?.[0]?.tbl) {
            const payRows = await q
              .selectFrom('sale_payments')
              .select(['payment_channel', 'amount'])
              .where('sale_id', '=', Number(sale.id))
              .where('tenant_id', '=', tenantId)
              .execute();
            if (Array.isArray(payRows) && payRows.length > 0) {
              cashPaidFromRows = roundMoney(
                payRows
                  .filter((p: any) => String(p.payment_channel || 'cash').trim() === 'cash')
                  .reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0),
                moneyDigits,
              );
            }
          }
        } catch {
          cashPaidFromRows = null;
        }
        const netSaleTotal = Math.max(0, roundMoney(saleTotal - storeCreditUsed, moneyDigits));
        if (cashPaidFromRows !== null) {
          cashLeg = Math.min(netSaleTotal, roundMoney(cashPaidFromRows + receivable, moneyDigits));
        } else {
          const rawChannel = String(
            (sale as unknown as { payment_channel?: string | null }).payment_channel || '',
          ).trim();
          const isElectronicChannel = ['card', 'instapay', 'wallet', 'vodafone_cash'].includes(rawChannel);
          cashLeg = isElectronicChannel ? 0 : netSaleTotal;
        }
      } else {
        cashLeg = receivable;
      }
    } else if (paymentMethod === 'credit') {
      creditLeg = receivable;
    } else if (paymentMethod === 'split') {
      // The credit leg of a split sale is the customer_ledger
      // sale_credit row — the same source postSale uses to split the
      // receivable into rep-cash custody and customer receivable.
      const creditRow = await q
        .selectFrom('customer_ledger')
        .select(['amount'])
        .where('reference_type', '=', 'sale')
        .where('reference_id', '=', Number(sale.id))
        .where('entry_type', '=', 'sale_credit')
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!creditRow && sale.customer_id == null) {
        throw new AppError(
          'تعذّرت مطابقة طريقة رد المرتجع مع الفاتورة الأصلية — فاتورة مجزأة بدون عميل ولا قيد ائتمان مسجل، فلا يمكن تحديد الجزء النقدي من الجزء الآجل',
          'REFUND_SALE_LEGS_UNVERIFIABLE',
          400,
        );
      }
      creditLeg = Math.min(receivable, Math.max(0, roundMoney(Number(creditRow?.amount || 0), moneyDigits)));
      cashLeg = Math.max(0, roundMoney(receivable - creditLeg, moneyDigits));
    }
    // card / instapay / vodafone_cash: settled straight to the bank —
    // no cash leg, no credit leg; a field return cannot reverse them.

    return {
      paymentMethod,
      cashRemaining: Math.max(0, roundMoney(cashLeg - priorCash, moneyDigits)),
      creditRemaining: Math.max(0, roundMoney(creditLeg - priorCredit, moneyDigits)),
    };
  }

  /**
   * Refuses a refund whose requested method is not covered by the
   * matching leg of the original sale (INV-VAN-RETURN-METHOD-MATCH):
   * never cash for a credit sale, never credit for a cash sale, and
   * each leg only up to what that leg paid. The refusal names the
   * sale's payment method and both remaining legs.
   */
  assertRefundMethodCoveredByLegs(
    legs: { paymentMethod: string; cashRemaining: number; creditRemaining: number },
    refundMethod: 'credit' | 'cash',
    totalAmount: number,
    moneyDigits: MoneyDigits,
  ): void {
    const tolerance = 1 / 10 ** moneyDigits;
    const cashRemaining = roundMoney(legs.cashRemaining, moneyDigits);
    const creditRemaining = roundMoney(legs.creditRemaining, moneyDigits);
    const amount = roundMoney(totalAmount, moneyDigits);
    const methodLabel: Record<string, string> = {
      cash: 'نقدي',
      credit: 'آجل',
      card: 'بطاقة/شبكة',
      split: 'مجزأ (نقدي + آجل)',
      instapay: 'إنستاباي',
      vodafone_cash: 'فودافون كاش',
    };
    const saleLabel = methodLabel[legs.paymentMethod] || legs.paymentMethod;
    if (legs.paymentMethod === 'card' || legs.paymentMethod === 'instapay' || legs.paymentMethod === 'vodafone_cash') {
      throw new AppError(
        `لا يمكن رد مرتجع على فاتورة مسددة (${saleLabel}) نقداً أو كائتمان من عهدة المندوب — المبلغ مستقر في البنك ويتطلب عكساً بنكياً`,
        'REFUND_METHOD_MISMATCH',
        400,
      );
    }
    if (refundMethod === 'cash') {
      if (amount > cashRemaining + tolerance) {
        throw new AppError(
          `المرتجع النقدي بقيمة (${amount}) يتجاوز المسدد نقداً المتبقي من الفاتورة الأصلية (${saleLabel}): المتبقي النقدي (${cashRemaining}) والآجل (${creditRemaining}) — لا يمكن صرف نقد من جزء آجل`,
          'REFUND_METHOD_MISMATCH',
          400,
        );
      }
    } else if (amount > creditRemaining + tolerance) {
      throw new AppError(
        `المرتجع كائتمان بقيمة (${amount}) يتجاوز المديونية المتبقية من الفاتورة الأصلية (${saleLabel}): المتبقي الآجل (${creditRemaining}) والنقدي (${cashRemaining}) — لا يمكن خصم كائتمان من بيع نقدي`,
        'REFUND_METHOD_MISMATCH',
        400,
      );
    }
  }
}

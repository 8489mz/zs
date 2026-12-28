import { Kysely, sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { Database } from '../../../../database/database.types';
import {
  tenantBaseCurrency,
  currencyMoneyDigits,
  roundMoney,
  type MoneyDigits,
} from '../../../accounting/accounting-door';
import { computeEffectiveSaleLineNetUnit } from './refund-legs-cluster.slice';
import { effectiveSaleLineNetTotal, fieldReturnExactLineValue } from './field-return-exact-value.helper';
import { adjustClosingReturnTotal, lateDiscountGoodsCap } from '../../../../common/utils/van-late-discount.helper';

export type GetCustomerEligibleSalesBoundDeps = {
  computeAlreadyReturnedQtyBySaleItem(tenantId: string, saleIds: number[]): Promise<Map<number, number>>;
};

export class GetCustomerEligibleSalesSlice {
  private readonly bound: GetCustomerEligibleSalesBoundDeps;

  constructor(
    private readonly db: Kysely<Database>,
    bound: GetCustomerEligibleSalesBoundDeps,
  ) {
    this.bound = bound;
  }

  private get anyDb(): any {
    return this.db;
  }

  private computeAlreadyReturnedQtyBySaleItem(tenantId: string, saleIds: number[]): Promise<Map<number, number>> {
    return this.bound.computeAlreadyReturnedQtyBySaleItem(tenantId, saleIds);
  }

  /**
   * Fetches recent sales for a customer with eligible items and their calculated net unit prices.
   * When `repId` is provided (from the driver portal), strictly isolates to sales owned by that rep.
   *
   * INV-VAN-ELIGIBLE-SALES-NET-PRICE-PARITY (Claude PR94 remaining
   * item 2): the screen price must be the price submit accepts, so
   * this read feeds computeEffectiveSaleLineNetUnit the SAME inputs
   * submitFieldReturn uses — the aggregated lateDiscountAmount
   * (one grouped query for all sales, never per-sale), each line's
   * net_line_total + allocated_tax, and the sale's delivery_fee /
   * service_charge / tip_amount. Without them a 2x50 invoice with a
   * 40 late discount showed 50 on screen and submit refused it
   * against the true net 30. Each item also carries the exact
   * netLineTotal and the sale its exact remainingReturnableAmount,
   * so the form total for a full-qty / closing return is the exact
   * net line / remainder the server will record, never
   * rounded-unit x qty.
   */
  async getCustomerEligibleSales(tenantId: string, customerId: number, repId?: number) {
    // Book digits resolved once (D4): the derived net unit price below
    // rounds at book digits, never a hardcoded 2dp.
    const moneyDigits: MoneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.db, tenantId));
    const round = (value: number) => roundMoney(value, moneyDigits);
    let query = this.anyDb
      .selectFrom('sales as s')
      .leftJoin('van_sales_trips as vt', (join: any) =>
        join.onRef('vt.id', '=', 's.van_trip_id').onRef('vt.tenant_id', '=', 's.tenant_id'),
      )
      .select([
        's.id',
        's.doc_no as docNo',
        's.created_at as createdAt',
        sql<number>`cast(coalesce(s.total, 0) as numeric)`.as('total'),
        sql<number>`cast(coalesce(s.discount, 0) as numeric)`.as('discount'),
        // INV-VAN-RETURN-REFUND-METHOD-DEFAULT: the return form
        // defaults the settlement from the source invoice's payment
        // type — without this the form hardcoded 'credit' and a
        // return against a cash invoice was refused by the server.
        's.payment_type as paymentType',
        sql<number>`cast(coalesce(s.paid_amount, 0) as numeric)`.as('paidAmount'),
        // Fee/tip columns ride to_jsonb so a minimal schema without
        // them reads null (zero) instead of aborting the read; the
        // values feed the same net-price basis submit uses.
        sql<number | null>`cast(to_jsonb(s)->>'delivery_fee' as numeric)`.as('delivery_fee'),
        sql<number | null>`cast(to_jsonb(s)->>'service_charge' as numeric)`.as('service_charge'),
        sql<number | null>`cast(to_jsonb(s)->>'tip_amount' as numeric)`.as('tip_amount'),
      ])
      .where('s.customer_id', '=', customerId)
      .where('s.tenant_id', '=', tenantId)
      .where('s.status', '=', 'posted');

    if (repId !== undefined && repId !== null && Number(repId) > 0) {
      query = query.where(sql<boolean>`coalesce(s.delivery_rep_id, vt.rep_id) = ${Number(repId)}`);
    }

    const sales = await query.orderBy('s.id', 'desc').limit(20).execute();

    if (!sales.length) return [];

    const saleIds = sales.map((s: any) => Number(s.id));

    // Aggregated late discounts for ALL listed sales in ONE grouped
    // query. A minimal schema without the table reads zero, exactly
    // like fetchLateDiscountTotals; any other read failure throws
    // instead of silently showing gross prices.
    const lateBySaleId = new Map<number, number>();
    const lateReg = await sql<{
      tbl: string | null;
    }>`select to_regclass('public.van_late_discounts')::text as tbl`.execute(this.anyDb);
    if (lateReg.rows?.[0]?.tbl) {
      const lateRows = await this.anyDb
        .selectFrom('van_late_discounts')
        .select([
          'sale_id',
          sql<number>`COALESCE(SUM(amount), 0)`.as('amount'),
          sql<number>`COALESCE(SUM(cash_amount), 0)`.as('cashAmount'),
          sql<number>`COALESCE(SUM(credit_amount), 0)`.as('creditAmount'),
          sql<number>`COALESCE(SUM(electronic_amount), 0)`.as('electronicAmount'),
        ])
        .where('tenant_id', '=', tenantId)
        .where('sale_id', 'in', saleIds)
        .groupBy('sale_id')
        .execute();
      for (const row of lateRows || []) {
        const amount = Number(row.amount || 0);
        const legs = Number(row.cashAmount || 0) + Number(row.creditAmount || 0) + Number(row.electronicAmount || 0);
        // Same consistency gate fetchLateDiscountTotals applies at
        // submit: inconsistent legs refuse instead of pricing the
        // screen from money that does not add up.
        if (![amount, legs].every((value) => Number.isFinite(value) && value >= 0) || Math.abs(legs - amount) > 0.005) {
          throw new AppError(
            'بيانات الخصم اللاحق على الفاتورة غير متسقة؛ راجع الخصم قبل إتمام العملية',
            'VAN_LATE_DISCOUNT_INCONSISTENT',
            409,
          );
        }
        lateBySaleId.set(Number(row.sale_id), amount);
      }
    }

    // Prior returned goods per sale (field pending/approved + office
    // documents), aggregated — the exact-remainder basis for
    // remainingReturnableAmount below.
    const priorGoodsBySaleId = new Map<number, { amount: number; docs: number }>();
    const addPrior = (saleId: number, amount: number, docs: number) => {
      const prior = priorGoodsBySaleId.get(saleId) || { amount: 0, docs: 0 };
      prior.amount += amount;
      prior.docs += docs;
      priorGoodsBySaleId.set(saleId, prior);
    };
    const fieldPriorRows = await this.anyDb
      .selectFrom('van_field_returns')
      .select(['sale_id', sql<number>`COALESCE(SUM(total_amount), 0)`.as('amount'), sql<number>`COUNT(*)`.as('docs')])
      .where('tenant_id', '=', tenantId)
      .where('sale_id', 'in', saleIds)
      .where(sql<boolean>`status in ('approved', 'pending_approval')`)
      .groupBy('sale_id')
      .execute();
    for (const row of fieldPriorRows || [])
      addPrior(Number(row.sale_id), Number(row.amount || 0), Number(row.docs || 0));
    const officeReg = await sql<{
      tbl: string | null;
    }>`select to_regclass('public.return_documents')::text as tbl`.execute(this.anyDb);
    if (officeReg.rows?.[0]?.tbl) {
      const officePriorRows = await this.anyDb
        .selectFrom('return_documents')
        .select(['invoice_id', sql<number>`COALESCE(SUM(total), 0)`.as('amount'), sql<number>`COUNT(*)`.as('docs')])
        .where('tenant_id', '=', tenantId)
        .where('return_type', '=', 'sale')
        .where('invoice_id', 'in', saleIds)
        .groupBy('invoice_id')
        .execute();
      for (const row of officePriorRows || []) {
        addPrior(Number(row.invoice_id), Number(row.amount || 0), Number(row.docs || 0));
      }
    }

    // No products join: nothing is selected from it, and the inner
    // join hid sale lines whose product row is gone — submit prices
    // those lines, so the screen must list them.
    const items = await this.anyDb
      .selectFrom('sale_items as si')
      .select([
        'si.id as saleItemId',
        'si.sale_id as saleId',
        'si.product_id as productId',
        'si.product_name as productName',
        sql<number>`cast(coalesce(si.qty, 0) as numeric)`.as('soldQty'),
        sql<number>`cast(coalesce(si.unit_price, 0) as numeric)`.as('unitPrice'),
        sql<number>`cast(coalesce(si.line_total, 0) as numeric)`.as('lineTotal'),
        // Net pricing columns ride to_jsonb (null preserved) so the
        // effective net basis matches submit's selectAll lines even
        // on a minimal schema without them.
        sql<number | null>`cast(to_jsonb(si)->>'net_line_total' as numeric)`.as('netLineTotal'),
        sql<number | null>`cast(to_jsonb(si)->>'allocated_tax' as numeric)`.as('allocatedTax'),
        // INV-VAN-FIELD-RETURN-CARTON-QTY: the return form and the
        // approval need the sale unit — without it a carton return
        // posts its raw qty as pieces.
        sql<number>`cast(coalesce(si.unit_multiplier, 1) as numeric)`.as('unitMultiplier'),
        sql<string>`coalesce(si.unit_name, 'قطعة')`.as('unitName'),
      ])
      .where('si.sale_id', 'in', saleIds)
      .where('si.tenant_id', '=', tenantId)
      .execute();

    const returnedQtyBySaleItem = await this.computeAlreadyReturnedQtyBySaleItem(tenantId, saleIds);
    const saleById = new Map<number, any>(
      sales.map((s: any) => [Number(s.id), { ...s, lateDiscountAmount: lateBySaleId.get(Number(s.id)) || 0 }]),
    );
    const rawItemsBySale = new Map<number, any[]>();
    for (const it of items) {
      const sid = Number(it.saleId);
      const raw = {
        qty: Number(it.soldQty || 0),
        lineTotal: it.lineTotal,
        netLineTotal: it.netLineTotal,
        allocatedTax: it.allocatedTax,
      };
      if (!rawItemsBySale.has(sid)) rawItemsBySale.set(sid, []);
      rawItemsBySale.get(sid)!.push(raw);
      it.rawLine = raw;
    }

    const itemsBySale = new Map<number, any[]>();
    const theoreticalRemainingBySale = new Map<number, number>();
    for (const it of items) {
      const sid = Number(it.saleId);
      const soldQty = Number(it.soldQty || 0);
      const saleObj = saleById.get(sid) || {};
      const saleItemsList = rawItemsBySale.get(sid) || [it.rawLine];
      const netUnitPrice = computeEffectiveSaleLineNetUnit(it.rawLine, saleObj, saleItemsList, moneyDigits);
      const netLineTotal = round(effectiveSaleLineNetTotal(it.rawLine, saleObj, saleItemsList));
      const alreadyReturned = returnedQtyBySaleItem.get(Number(it.saleItemId)) || 0;
      const remainingReturnableQty = Math.max(0, soldQty - alreadyReturned);
      const remainingValue =
        remainingReturnableQty > 0
          ? fieldReturnExactLineValue({
              line: it.rawLine,
              sale: saleObj,
              allSaleLines: saleItemsList,
              priorQty: alreadyReturned,
              requestedQty: remainingReturnableQty,
              moneyDigits,
            })
          : 0;
      theoreticalRemainingBySale.set(sid, round((theoreticalRemainingBySale.get(sid) || 0) + remainingValue));

      const entry = {
        saleItemId: Number(it.saleItemId),
        productId: Number(it.productId),
        productName: it.productName,
        soldQty,
        alreadyReturnedQty: alreadyReturned,
        remainingReturnableQty,
        unitPrice: Number(it.unitPrice || 0),
        netUnitPrice,
        netLineTotal,
        unitMultiplier: Number(it.unitMultiplier || 1),
        unitName: String(it.unitName || 'قطعة'),
      };

      if (!itemsBySale.has(sid)) itemsBySale.set(sid, []);
      itemsBySale.get(sid)!.push(entry);
    }

    return sales.map((s: any) => {
      const saleId = Number(s.id);
      const lateDiscountAmount = lateBySaleId.get(saleId) || 0;
      const theoreticalRemaining = theoreticalRemainingBySale.get(saleId) || 0;
      const prior = priorGoodsBySaleId.get(saleId) || { amount: 0, docs: 0 };
      // Mirror the server closing adjustment exactly: the exact
      // remainder (goods cap - prior returned) only when the
      // difference from the per-line theoretical sum is rounding.
      const remainingReturnableAmount = adjustClosingReturnTotal({
        currentTotal: theoreticalRemaining,
        targetTotal: Math.max(0, round(lateDiscountGoodsCap(s, lateDiscountAmount, round) - prior.amount)),
        maxRoundingMinorUnits: (itemsBySale.get(saleId)?.length || 0) + prior.docs + 1,
        round,
        minorUnit: 1 / 10 ** moneyDigits,
      });
      return {
        id: saleId,
        docNo: s.docNo || `#${s.id}`,
        createdAt: String(s.createdAt),
        total: Number(s.total || 0),
        discount: Number(s.discount || 0),
        // INV-VAN-RETURN-REFUND-METHOD-DEFAULT: '' for a legacy NULL
        // payment_type — the form treats any non-'credit' as cash.
        paymentType: String(s.paymentType || ''),
        paidAmount: Number(s.paidAmount || 0),
        // Owed nets the late discount: a credit leg relieved by a
        // supervisor discount is not still owed (classification in
        // the return form reads this).
        remainingAmount: Math.max(0, Number(s.total || 0) - Number(s.paidAmount || 0) - lateDiscountAmount),
        lateDiscountAmount,
        remainingReturnableAmount,
        items: itemsBySale.get(saleId) || [],
      };
    });
  }
}

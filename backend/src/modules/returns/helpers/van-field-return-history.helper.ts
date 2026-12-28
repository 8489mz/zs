import { sql } from '../../../database/kysely';
import { attributeFieldReturnAmounts } from '../../../common/utils/van-late-discount.helper';

/**
 * Cross-workflow return history: approved/pending van field returns
 * on the sale count against the office return's remaining quantity
 * AND amount/tax per line, so items cannot be returned twice (once
 * in the van portal and again via /returns) and a mixed sequential
 * remainder prices from real history instead of zero. Extracted
 * from the sale-return writer (file-size cap); behaviour is the
 * writer's former inline block plus per-line amount/tax
 * attribution. A minimal schema without van_field_returns reads as
 * no field history.
 */
export async function applyPriorVanFieldReturns(args: {
  trx: any;
  tenantId: string;
  invoiceId: number;
  saleItems: any[];
  returnedQtyByLine: Map<number, number>;
  returnedAmountByLine: Map<number, number>;
  returnedTaxByLine: Map<number, number>;
  returnedQtyByProduct: Map<number, number>;
  priorAllocations: Array<{ tender: 'cash' | 'card' | 'store_credit' | 'receivable'; amount: number }>;
}): Promise<{ priorGoodsTotal: number; priorGoodsDocs: number }> {
  let priorGoodsTotal = 0;
  let priorGoodsDocs = 0;
  try {
    const vfrReg = await sql<{
      tbl: string | null;
    }>`select to_regclass('public.van_field_returns')::text as tbl`.execute(args.trx);
    if (!vfrReg.rows?.[0]?.tbl) return { priorGoodsTotal, priorGoodsDocs };
    const priorVanReturns = await args.trx
      .selectFrom('van_field_returns')
      .select(['items_json', 'refund_method', 'total_amount'])
      .where('sale_id', '=', Number(args.invoiceId))
      .where('tenant_id', '=', args.tenantId)
      .where(sql<boolean>`status in ('approved', 'pending_approval')`)
      .execute();
    for (const vr of priorVanReturns || []) {
      const parsed = typeof vr.items_json === 'string' ? JSON.parse(vr.items_json) : vr.items_json || [];
      for (const it of parsed) {
        const q = Number(it.qty || 0);
        if (!(q > 0)) continue;
        const pid = Number(it.productId || 0);
        if (pid > 0) args.returnedQtyByProduct.set(pid, (args.returnedQtyByProduct.get(pid) || 0) + q);
      }
      const vrAmt = Number(vr.total_amount || 0);
      for (const [sid, entry] of attributeFieldReturnAmounts(parsed, vrAmt, args.saleItems)) {
        args.returnedQtyByLine.set(sid, (args.returnedQtyByLine.get(sid) || 0) + entry.qty);
        args.returnedAmountByLine.set(sid, (args.returnedAmountByLine.get(sid) || 0) + entry.amount);
        args.returnedTaxByLine.set(sid, (args.returnedTaxByLine.get(sid) || 0) + entry.tax);
      }
      if (vrAmt > 0) {
        priorGoodsTotal += vrAmt;
        priorGoodsDocs += 1;
        args.priorAllocations.push({ tender: vr.refund_method === 'cash' ? 'cash' : 'receivable', amount: vrAmt });
      }
    }
  } catch {
    // Minimal test schema without van_field_returns
  }
  return { priorGoodsTotal, priorGoodsDocs };
}

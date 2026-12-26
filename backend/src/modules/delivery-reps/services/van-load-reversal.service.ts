import { Inject, Injectable, Optional } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { authorizeManagerSecret } from '../../../common/utils/manager-approval';
import { AuditService, AUDIT_EVENT_CODES } from '../../../core/audit/audit.service';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import {
  AccountingPostingService,
  AccountingTenantFoundationService,
  currencyMoneyDigits,
  roundMoney,
  tenantBaseCurrency,
} from '../../accounting/accounting-door';
import { generateDailySequenceNumber, getOrCreateVanLocation, moveVanStock } from './van-common.util';
import { moveVanInventoryBatches, moveVanPharmacyBatchesHelper } from './van-inventory-batches.helper';

/**
 * INV-VAN-LOAD-REVERSAL-DOCUMENT: a dispatched load permit is a
 * posted document — it is never edited or deleted to take an item
 * back off the van. The supervisor returns a quantity through a
 * NEW linked reversal document (a received stock_transfer from the
 * van location back to the permit's source warehouse, note naming
 * the permit + reason + a machine marker), with paired stock
 * movements, FEFO batches travelling back, a balanced unload
 * journal keyed on the reversal document, the trip loaded_amount
 * reduced by the returned retail value, and an audit row. The
 * original permit row and its approved_items stay byte-identical.
 *
 * Guards: dispatched permits only, trip still open and not
 * submitted/settled, quantity capped by (permit line qty − prior
 * reversals) AND by what is physically still on the van — a sold
 * quantity can never be "returned". Supervisor password (manager
 * secret) is required for every return.
 */
@Injectable()
export class VanLoadReversalService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly injectedAccountingPosting?: AccountingPostingService,
  ) {}

  private accountingPostingInstance?: AccountingPostingService;
  private get accountingPosting(): AccountingPostingService {
    return (this.accountingPostingInstance ??=
      this.injectedAccountingPosting ?? new AccountingPostingService(new AccountingTenantFoundationService()));
  }

  private get anyDb(): any {
    return this.db;
  }

  async returnDispatchedLoadItem(
    tenantId: string,
    accountId: string,
    requisitionId: number,
    payload: { productId: number; qty: number; supervisorPassword: string },
    auth: AuthContext,
  ) {
    const productId = Number(payload.productId);
    const qty = Number(Number(payload.qty || 0).toFixed(3));
    const reason = 'إرجاع بطلب المشرف من صفحة أذونات التحميل';
    if (!productId || !(qty > 0)) {
      throw new AppError('يرجى تحديد الصنف وكمية إرجاع أكبر من صفر', 'INVALID_RETURN_QTY', 400);
    }
    if (!String(payload.supervisorPassword || '').trim()) {
      throw new AppError('يرجى إدخال كلمة مرور المشرف لتأكيد الإرجاع', 'SUPERVISOR_PASSWORD_REQUIRED', 400);
    }
    // Manager-secret check on the pool handle, before the stock
    // transaction: a wrong password never opens a write path, and
    // the repeated-failure audit row is not rolled back with it.
    const authorized = await authorizeManagerSecret(this.db, auth, payload.supervisorPassword);

    return await this.db.transaction().execute(async (trx) => {
      const trxAny = trx as any;
      const req = await trxAny
        .selectFrom('van_load_requisitions')
        .selectAll()
        .where('id', '=', requisitionId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!req) throw new AppError('إذن التحميل غير موجود', 'REQUISITION_NOT_FOUND', 404);
      if (req.status !== 'dispatched' || !req.trip_id) {
        throw new AppError(
          'الإرجاع للمخزن متاح فقط لإذن تم صرفه وتحميله على العربية؛ الإذن المعلّق يُعدَّل قبل الصرف',
          'REQUISITION_NOT_DISPATCHED',
          409,
        );
      }

      const trip = await trxAny
        .selectFrom('van_sales_trips')
        .selectAll()
        .where('id', '=', Number(req.trip_id))
        .where('rep_id', '=', Number(req.rep_id))
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (
        !trip ||
        trip.status !== 'open' ||
        trip.settlement_status === 'settled' ||
        trip.settlement_status === 'submitted_by_rep'
      ) {
        throw new AppError(
          'رحلة هذا الإذن تمت تصفيتها أو تقديمها للتصفية؛ لا يمكن إرجاع صنف منها للمخزن',
          'TRIP_ALREADY_SETTLED',
          409,
        );
      }

      const parseItems = (raw: any): any[] => {
        try {
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      };
      const approved = parseItems(req.approved_items);
      const lines = (approved.length > 0 ? approved : parseItems(req.requested_items)).filter(
        (it: any) => Number(it.productId) === productId,
      );
      if (lines.length === 0) {
        throw new AppError('هذا الصنف ليس ضمن أصناف إذن التحميل', 'ITEM_NOT_ON_PERMIT', 400);
      }
      // Loaded qty grouped by the warehouse each line came from, so
      // the goods return to the exact source they left.
      const loadedBySource = new Map<number, number>();
      for (const line of lines) {
        const sourceId = Number(line.sourceWarehouseId || req.source_warehouse_id);
        loadedBySource.set(sourceId, (loadedBySource.get(sourceId) || 0) + Number(line.qty || 0));
      }
      const loadedQty = [...loadedBySource.values()].reduce((sum, value) => sum + value, 0);

      const marker = `[van-load-reversal:req:${requisitionId}]`;
      const priorRows = await trxAny
        .selectFrom('stock_transfer_items as sti')
        .innerJoin('stock_transfers as st', (join: any) =>
          join.onRef('st.id', '=', 'sti.transfer_id').onRef('st.tenant_id', '=', 'sti.tenant_id'),
        )
        .select(['sti.qty as qty', 'st.to_location_id as toLocationId'])
        .where('sti.tenant_id', '=', tenantId)
        .where('sti.product_id', '=', productId)
        .where('st.status', '=', 'received')
        .where(sql<boolean>`st.note LIKE ${'%' + marker + '%'}`)
        .execute();
      const priorBySource = new Map<number, number>();
      let priorQty = 0;
      for (const row of priorRows || []) {
        priorQty += Number(row.qty || 0);
        const toId = Number(row.toLocationId || 0);
        priorBySource.set(toId, (priorBySource.get(toId) || 0) + Number(row.qty || 0));
      }
      const remainingOnPermit = Number((loadedQty - priorQty).toFixed(3));
      if (qty > remainingOnPermit) {
        throw new AppError(
          `كمية الإرجاع أكبر من المتبقي من هذا الصنف على الإذن. المحمّل: ${loadedQty}، أُرجع قبل كده: ${priorQty}، المتبقي: ${Math.max(0, remainingOnPermit)}`,
          'RETURN_QTY_EXCEEDS_PERMIT',
          400,
        );
      }

      const prod = await trxAny
        .selectFrom('products')
        .select(['id', 'name', 'cost_price', 'retail_price'])
        .where('id', '=', productId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!prod) throw new AppError(`الصنف رقم #${productId} غير موجود في النظام`, 'PRODUCT_NOT_FOUND', 404);

      const vanLoc = await getOrCreateVanLocation(trx as any, Number(req.rep_id), tenantId, accountId);
      const vanStock = await trxAny
        .selectFrom('product_location_stock')
        .select(['qty'])
        .where('product_id', '=', productId)
        .where('location_id', '=', vanLoc.id)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      const onVanQty = Number(vanStock?.qty || 0);
      if (qty > onVanQty) {
        throw new AppError(
          `لا يمكن إرجاع ${qty} من "${prod.name || productId}" لأن الموجود فعلياً على العربية ${onVanQty} بس — الفرق اتباع أو خرج من العربية، والمباع لا يُرجَع للمخزن`,
          'RETURN_QTY_EXCEEDS_VAN_STOCK',
          400,
        );
      }

      const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, tenantId));
      const unitCost = Number(prod.cost_price || 0);
      const unitPrice = Number(prod.retail_price || 0);

      // Allocate the return across the permit's source warehouses.
      let stillToReturn = qty;
      const documents: { transferId: number; docNo: string; warehouseId: number; qty: number }[] = [];
      for (const [sourceId, sourceLoaded] of [...loadedBySource.entries()].sort((a, b) => a[0] - b[0])) {
        if (stillToReturn <= 0) break;
        const sourceRemaining = Number((sourceLoaded - (priorBySource.get(sourceId) || 0)).toFixed(3));
        const returnQty = Math.min(stillToReturn, Math.max(0, sourceRemaining));
        if (returnQty <= 0) continue;
        stillToReturn = Number((stillToReturn - returnQty).toFixed(3));

        const warehouse = await trxAny
          .selectFrom('stock_locations')
          .select(['id', 'name', 'branch_id'])
          .where('id', '=', sourceId)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        if (!warehouse) throw new AppError('مستودع مصدر الإذن غير موجود', 'SOURCE_WAREHOUSE_NOT_FOUND', 404);

        const note = `إرجاع صنف من إذن تحميل #${req.doc_no} إلى المخزن — الصنف: ${prod.name || productId}، الكمية: ${returnQty} — السبب: ${reason} ${marker}`;
        const inserted = await trxAny
          .insertInto('stock_transfers')
          .values({
            tenant_id: tenantId,
            account_id: accountId,
            doc_no: null,
            from_location_id: vanLoc.id,
            to_location_id: sourceId,
            from_branch_id: null,
            to_branch_id: warehouse.branch_id ?? null,
            status: 'received',
            note,
            recipient_name: null,
            created_by: auth.userId ?? null,
            received_by: auth.userId ?? null,
            received_at: sql`NOW()`,
          })
          .returning(['id'])
          .executeTakeFirstOrThrow();
        const transferId = Number(inserted.id);
        const docNo = await generateDailySequenceNumber(trx, this.db, 'stock_transfers', 'doc_no', 'VLR', tenantId);
        await trxAny
          .updateTable('stock_transfers')
          .set({ doc_no: docNo, updated_at: sql`NOW()` })
          .where('id', '=', transferId)
          .where('tenant_id', '=', tenantId)
          .execute();
        await trxAny
          .insertInto('stock_transfer_items')
          .values({
            tenant_id: tenantId,
            account_id: accountId,
            transfer_id: transferId,
            product_id: productId,
            product_name: prod.name || '',
            qty: returnQty,
            dispatched_qty: returnQty,
            received_qty: returnQty,
            variance_qty: 0,
          })
          .execute();

        await moveVanStock(trx as any, {
          productId,
          delta: -returnQty,
          locationId: vanLoc.id,
          tenantId,
          accountId,
          userId: auth.userId ?? null,
          movementType: 'van_load_return_out',
          note: `إرجاع صنف من إذن تحميل #${req.doc_no} — خروج من العربية (${docNo})`,
          referenceType: 'transfer',
          referenceId: transferId,
          skipGlobalUpdate: false,
          unitCost,
        });
        await moveVanPharmacyBatchesHelper(
          trx as any,
          { tenantId, accountId },
          productId,
          returnQty,
          vanLoc.id,
          sourceId,
        );
        await moveVanInventoryBatches(trx as any, { tenantId, accountId }, productId, returnQty, vanLoc.id, sourceId);
        await moveVanStock(trx as any, {
          productId,
          delta: returnQty,
          locationId: sourceId,
          tenantId,
          accountId,
          userId: auth.userId ?? null,
          movementType: 'van_load_return_in',
          note: `إرجاع صنف من إذن تحميل #${req.doc_no} — دخول للمخزن (${docNo})`,
          referenceType: 'transfer',
          referenceId: transferId,
          skipGlobalUpdate: false,
          unitCost,
        });

        if (unitCost > 0) {
          await this.accountingPosting.postVanStockTransfer(
            trx,
            Number(trip.id),
            {
              sourceLocationId: vanLoc.id,
              targetLocationId: sourceId,
              totalCost: unitCost * returnQty,
              branchId: warehouse.branch_id ?? null,
              type: 'unload',
              repId: Number(req.rep_id),
              journalSourceType: 'van_load_reversal',
              journalSourceId: transferId,
              dedup: true,
            },
            auth,
          );
        }
        documents.push({ transferId, docNo, warehouseId: sourceId, qty: returnQty });
      }
      if (documents.length === 0 || stillToReturn > 0) {
        throw new AppError('تعذر توزيع كمية الإرجاع على مستودعات مصدر الإذن', 'RETURN_ALLOCATION_FAILED', 409);
      }

      await trxAny
        .updateTable('van_sales_trips')
        .set({
          loaded_amount: sql`COALESCE(loaded_amount, 0) - ${roundMoney(unitPrice * qty, moneyDigits)}`,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', Number(trip.id))
        .where('tenant_id', '=', tenantId)
        .execute();

      if (this.audit && typeof this.audit.logWithExecutor === 'function') {
        await this.audit.logWithExecutor(
          trx as any,
          'إرجاع صنف من إذن تحميل مصروف للمخزن',
          `أرجع المشرف ${authorized.authorizedByName} كمية ${qty} من الصنف "${prod.name || productId}" من إذن التحميل #${req.doc_no} (رحلة #${trip.id}) إلى المخزن بمستند إرجاع ${documents.map((d) => d.docNo).join('، ')} — السبب: ${reason}. الإذن الأصلي لم يُعدَّل.`,
          { userId: auth.userId ?? null, tenantId, accountId },
          { eventCode: AUDIT_EVENT_CODES.VAN_LOAD_ITEM_RETURNED },
        );
      }

      return {
        ok: true,
        requisitionId,
        docNo: req.doc_no,
        tripId: Number(trip.id),
        productId,
        returnedQty: qty,
        remainingOnPermit: Number((remainingOnPermit - qty).toFixed(3)),
        documents,
      };
    });
  }
}

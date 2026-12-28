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
  generateDailySequenceNumber,
  moveVanStock,
  roundMoney,
  tenantBaseCurrency,
} from './van-common.util';
import { moveVanInventoryBatches, moveVanPharmacyBatchesHelper } from './van-inventory-batches.helper';
import { allocateVehicleReturnToPermits, allocationMarkers } from './van-load-return-allocation.helper';

/**
 * INV-VAN-SUPERVISOR-VEHICLE-STOCK (owner 2026-12-27): everything
 * about the goods physically in a vehicle lives inside إدارة الفان
 * (أذونات التحميل ← مخزن السيارة), never in the sidebar locations
 * page. The supervisor sees each van rep's vehicle stock (book qty
 * per item), whether a morning count is still owed from last
 * night's cash-only close, and whether a trip is open.
 *
 * Morning count: resolved through the SAME deferred-count engine
 * the rep uses (count every snapshot item, shortage/overage
 * journals, keep all / return all / return part) — the supervisor
 * door only adds the actor. No second count logic.
 *
 * Direct return (no count owed — anytime, mid-trip included): supervisor password, quantities
 * capped by what is on the vehicle, ONE received stock_transfer
 * document (VLR) vehicle -> chosen warehouse with paired movements,
 * FEFO batches travelling back, a balanced unload journal and an
 * audit row. clientTxId retry returns the first document.
 * A pending morning count still resolves first (count disposition
 * includes keep / return all / return part in the same screen).
 */
@Injectable()
export class VanVehicleStockAdminService {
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

  async listVehicleStock(tenantId: string) {
    const reps = await this.anyDb
      .selectFrom('delivery_representatives as dr')
      .leftJoin('stock_locations as loc', (join: any) =>
        join.onRef('loc.id', '=', 'dr.van_location_id').onRef('loc.tenant_id', '=', 'dr.tenant_id'),
      )
      .leftJoin('fleet_vehicles as fv', (join: any) =>
        join.onRef('fv.assigned_rep_id', '=', 'dr.id').onRef('fv.tenant_id', '=', 'dr.tenant_id'),
      )
      .select([
        'dr.id as repId',
        'dr.name as repName',
        'dr.vehicle_plate as vehiclePlate',
        'dr.van_location_id as vanLocationId',
        sql<string>`coalesce(loc.name, '')`.as('vanLocationName'),
        sql<string>`coalesce(fv.plate_number, '')`.as('fleetPlate'),
      ])
      .where('dr.tenant_id', '=', tenantId)
      .where('dr.is_active', '=', true)
      .where((eb: any) => eb.or([eb('dr.is_van_rep', '=', true), eb('dr.van_location_id', 'is not', null)]))
      .orderBy('dr.name', 'asc')
      .execute();

    const vehicles: any[] = [];
    for (const rep of reps) {
      const repId = Number(rep.repId);
      const vanLocationId = rep.vanLocationId ? Number(rep.vanLocationId) : null;
      const [openTrip, pendingDeferred, items] = await Promise.all([
        this.anyDb
          .selectFrom('van_sales_trips')
          .select(['id', 'opened_at', 'source_warehouse_id'])
          .where('tenant_id', '=', tenantId)
          .where('rep_id', '=', repId)
          .where('status', '=', 'open')
          .orderBy('id', 'desc')
          .executeTakeFirst(),
        this.anyDb
          .selectFrom('van_sales_trips')
          .select(['id', 'stock_count_deferred_at', 'stock_count_snapshot', 'source_warehouse_id'])
          .where('tenant_id', '=', tenantId)
          .where('rep_id', '=', repId)
          .where('stock_count_deferred_at', 'is not', null)
          .where('stock_count_resolved_at', 'is', null)
          .orderBy('id', 'desc')
          .executeTakeFirst()
          .catch(() => null),
        vanLocationId
          ? this.anyDb
              .selectFrom('product_location_stock as pls')
              .innerJoin('products as p', (join: any) =>
                join.onRef('p.id', '=', 'pls.product_id').onRef('p.tenant_id', '=', 'pls.tenant_id'),
              )
              .select([
                'p.id as productId',
                'p.name as productName',
                sql<number>`cast(coalesce(pls.qty, 0) as numeric)`.as('qty'),
                sql<number>`cast(coalesce(p.cost_price, 0) as numeric)`.as('costPrice'),
                sql<number>`cast(coalesce(p.retail_price, 0) as numeric)`.as('retailPrice'),
              ])
              .where('pls.location_id', '=', vanLocationId)
              .where('pls.tenant_id', '=', tenantId)
              .where(sql<boolean>`cast(pls.qty as numeric) > 0`)
              .orderBy('p.name', 'asc')
              .execute()
          : Promise.resolve([]),
      ]);
      const snapshot =
        pendingDeferred == null
          ? []
          : typeof pendingDeferred.stock_count_snapshot === 'string'
            ? JSON.parse(pendingDeferred.stock_count_snapshot)
            : pendingDeferred.stock_count_snapshot || [];
      vehicles.push({
        repId,
        repName: String(rep.repName || ''),
        vehiclePlate: String(rep.fleetPlate || rep.vehiclePlate || ''),
        vanLocationId,
        vanLocationName: String(rep.vanLocationName || ''),
        openTrip: openTrip
          ? { tripId: Number(openTrip.id), openedAt: openTrip.opened_at ? String(openTrip.opened_at) : null }
          : null,
        pendingDeferredCount: pendingDeferred
          ? {
              tripId: Number(pendingDeferred.id),
              deferredAt: String(pendingDeferred.stock_count_deferred_at),
              sourceWarehouseId: pendingDeferred.source_warehouse_id
                ? Number(pendingDeferred.source_warehouse_id)
                : null,
              items: snapshot.map((i: any) => ({
                productId: Number(i.productId),
                productName: String(i.productName || ''),
                expectedQty: Number(i.expectedQty || 0),
              })),
            }
          : null,
        items: items.map((i: any) => ({
          productId: Number(i.productId),
          productName: String(i.productName || ''),
          qty: Number(i.qty || 0),
          costPrice: Number(i.costPrice || 0),
          retailPrice: Number(i.retailPrice || 0),
        })),
        totalQty: items.reduce((sum: number, i: any) => sum + Number(i.qty || 0), 0),
        totalRetailValue: roundMoney(
          items.reduce((sum: number, i: any) => sum + Number(i.qty || 0) * Number(i.retailPrice || 0), 0),
          2,
        ),
      });
    }
    return { ok: true, vehicles };
  }

  async returnVehicleStock(
    tenantId: string,
    accountId: string,
    repId: number,
    payload: {
      warehouseId: number;
      items: { productId: number; qty: number }[];
      supervisorPassword: string;
      clientTxId?: string;
    },
    auth: AuthContext,
  ) {
    const warehouseId = Number(payload.warehouseId);
    const byProduct = new Map<number, number>();
    for (const i of payload.items || []) {
      const productId = Number(i.productId);
      const qty = Number(Number(i.qty || 0).toFixed(3));
      if (productId > 0 && qty > 0)
        byProduct.set(productId, Number(((byProduct.get(productId) || 0) + qty).toFixed(3)));
    }
    const lines = [...byProduct.entries()]
      .map(([productId, qty]) => ({ productId, qty }))
      .sort((a, b) => a.productId - b.productId);
    if (!warehouseId || lines.length === 0) {
      throw new AppError('يرجى اختيار المخزن وتحديد كمية إرجاع أكبر من صفر لصنف واحد على الأقل', 'INVALID_RETURN', 400);
    }
    if (!String(payload.supervisorPassword || '').trim()) {
      throw new AppError('يرجى إدخال كلمة مرور المشرف لتأكيد الإرجاع', 'SUPERVISOR_PASSWORD_REQUIRED', 400);
    }
    const clientTxId = String(payload.clientTxId || '').trim();
    const marker = clientTxId ? `[van-vehicle-stock-return:${clientTxId}]` : '';
    if (marker) {
      const prior = await this.anyDb
        .selectFrom('stock_transfers')
        .select(['id', 'doc_no'])
        .where('tenant_id', '=', tenantId)
        .where(sql<boolean>`note LIKE ${'%' + marker + '%'}`)
        .executeTakeFirst();
      if (prior) {
        return { ok: true, docNo: prior.doc_no, transferId: Number(prior.id), duplicate: true };
      }
    }
    const authorized = await authorizeManagerSecret(this.db, auth, payload.supervisorPassword);

    return await this.db.transaction().execute(async (trx) => {
      const trxAny: Kysely<any> = trx;
      const rep = await trxAny
        .selectFrom('delivery_representatives')
        .select(['id', 'name', 'van_location_id', 'vehicle_plate'])
        .where('id', '=', repId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!rep) throw new AppError('المندوب غير موجود', 'REP_NOT_FOUND', 404);
      const vanLocationId = rep.van_location_id ? Number(rep.van_location_id) : null;
      if (!vanLocationId) {
        throw new AppError('هذا المندوب ليس له مخزن سيارة مسجل', 'NO_VAN_LOCATION', 409);
      }
      if (warehouseId === vanLocationId) {
        throw new AppError('المخزن المختار هو مخزن السيارة نفسه — اختر مخزناً آخر', 'RETURN_TO_SAME_LOCATION', 400);
      }
      const openTrip = await trxAny
        .selectFrom('van_sales_trips')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('rep_id', '=', repId)
        .where('status', '=', 'open')
        .orderBy('id', 'desc')
        .forUpdate()
        .executeTakeFirst();
      // INV-VAN-VEHICLE-RETURN-ANYTIME: return allowed mid-trip too;
      // open trip loaded_amount reduced below by retail value.
      const pendingDeferred = await trxAny
        .selectFrom('van_sales_trips')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('rep_id', '=', repId)
        .where('stock_count_deferred_at', 'is not', null)
        .where('stock_count_resolved_at', 'is', null)
        .orderBy('id', 'desc')
        .forUpdate()
        .executeTakeFirst()
        .catch(() => null);
      if (pendingDeferred) {
        throw new AppError(
          'فيه جرد صباحي معلّق على العربية دي — اعمل الجرد الأول واختار إرجاع الكل أو جزء منه من نفس الشاشة',
          'VAN_DEFERRED_COUNT_PENDING',
          409,
        );
      }
      const warehouse = await trxAny
        .selectFrom('stock_locations')
        .select(['id', 'name', 'branch_id', 'location_type'])
        .where('id', '=', warehouseId)
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .executeTakeFirst();
      if (!warehouse || warehouse.location_type === 'van_stock') {
        throw new AppError('المخزن المختار غير موجود أو ليس مخزناً ثابتاً', 'WAREHOUSE_NOT_FOUND', 404);
      }

      const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, tenantId));
      let totalCost = 0;
      let totalRetail = 0;
      const prepared: { productId: number; productName: string; qty: number; unitCost: number }[] = [];
      for (const line of lines) {
        const prod = await trxAny
          .selectFrom('products')
          .select(['id', 'name', 'cost_price', 'retail_price'])
          .where('id', '=', line.productId)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();
        if (!prod) throw new AppError(`الصنف رقم #${line.productId} غير موجود في النظام`, 'PRODUCT_NOT_FOUND', 404);
        const vanStock = await trxAny
          .selectFrom('product_location_stock')
          .select(['qty'])
          .where('product_id', '=', line.productId)
          .where('location_id', '=', vanLocationId)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();
        const onVanQty = Number(vanStock?.qty || 0);
        if (line.qty > onVanQty) {
          throw new AppError(
            onVanQty > 0
              ? `لا يمكن إرجاع ${line.qty} من "${prod.name || line.productId}" لأن الموجود على العربية ${onVanQty} بس`
              : `الصنف "${prod.name || line.productId}" مش موجود في العربية أصلاً — ما ينفعش يرجع منها للمخزن`,
            onVanQty > 0 ? 'RETURN_QTY_EXCEEDS_VAN_STOCK' : 'ITEM_NOT_IN_VEHICLE',
            400,
          );
        }
        const unitCost = Number(prod.cost_price || 0);
        totalCost = roundMoney(totalCost + unitCost * line.qty, moneyDigits);
        totalRetail = roundMoney(totalRetail + Number(prod.retail_price || 0) * line.qty, moneyDigits);
        prepared.push({ productId: line.productId, productName: String(prod.name || ''), qty: line.qty, unitCost });
      }

      const allocations = await allocateVehicleReturnToPermits(trxAny, tenantId, repId, prepared);
      const note =
        `إرجاع بضاعة سيارة ${rep.name || repId}${rep.vehicle_plate ? ` (${rep.vehicle_plate})` : ''} إلى ${warehouse.name || warehouseId} بطلب المشرف من صفحة مخزن السيارة` +
        (marker ? ` ${marker}` : '');
      const inserted = await trxAny
        .insertInto('stock_transfers')
        .values({
          tenant_id: tenantId,
          account_id: accountId,
          doc_no: null,
          from_location_id: vanLocationId,
          to_location_id: warehouseId,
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

      for (const line of prepared) {
        await trxAny
          .insertInto('stock_transfer_items')
          .values({
            tenant_id: tenantId,
            account_id: accountId,
            transfer_id: transferId,
            product_id: line.productId,
            product_name: line.productName,
            qty: line.qty,
            dispatched_qty: line.qty,
            received_qty: line.qty,
            variance_qty: 0,
          })
          .execute();
        await moveVanStock(trx, {
          productId: line.productId,
          delta: -line.qty,
          locationId: vanLocationId,
          tenantId,
          accountId,
          userId: auth.userId ?? null,
          movementType: 'van_unload_out',
          note: `إرجاع بضاعة السيارة للمخزن بطلب المشرف (${docNo}) ${allocationMarkers(allocations, line.productId)}`.trim(),
          referenceType: 'transfer',
          referenceId: transferId,
          skipGlobalUpdate: false,
          unitCost: line.unitCost,
        });
        await moveVanPharmacyBatchesHelper(
          trx,
          { tenantId, accountId },
          line.productId,
          line.qty,
          vanLocationId,
          warehouseId,
        );
        await moveVanInventoryBatches(
          trx,
          { tenantId, accountId },
          line.productId,
          line.qty,
          vanLocationId,
          warehouseId,
        );
        await moveVanStock(trx, {
          productId: line.productId,
          delta: line.qty,
          locationId: warehouseId,
          tenantId,
          accountId,
          userId: auth.userId ?? null,
          movementType: 'van_unload_in',
          note: `استلام بضاعة مرجعة من سيارة ${rep.name || repId} (${docNo})`,
          referenceType: 'transfer',
          referenceId: transferId,
          skipGlobalUpdate: false,
          unitCost: line.unitCost,
        });
      }

      if (openTrip && totalRetail > 0) {
        await trxAny
          .updateTable('van_sales_trips')
          .set({
            loaded_amount: sql`GREATEST(COALESCE(loaded_amount, 0) - ${totalRetail}, 0)`,
            updated_at: sql`NOW()`,
          })
          .where('id', '=', Number(openTrip.id))
          .where('tenant_id', '=', tenantId)
          .execute();
      }

      if (totalCost > 0) {
        const lastTrip = await trxAny
          .selectFrom('van_sales_trips')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where('rep_id', '=', repId)
          .orderBy('id', 'desc')
          .executeTakeFirst();
        await this.accountingPosting.postVanStockTransfer(
          trx,
          lastTrip ? Number(lastTrip.id) : transferId,
          {
            sourceLocationId: vanLocationId,
            targetLocationId: warehouseId,
            totalCost,
            branchId: warehouse.branch_id ?? null,
            type: 'unload',
            repId,
            journalSourceType: 'van_vehicle_stock_return',
            journalSourceId: transferId,
            dedup: true,
          },
          auth,
        );
      }

      if (this.audit && typeof this.audit.logWithExecutor === 'function') {
        await this.audit.logWithExecutor(
          trx,
          'إرجاع بضاعة سيارة للمخزن من صفحة مخزن السيارة',
          `أرجع المشرف ${authorized.authorizedByName} ${prepared.length} صنف من سيارة ${rep.name || repId} إلى ${warehouse.name || warehouseId} بمستند إرجاع ${docNo}.`,
          { userId: auth.userId ?? null, tenantId, accountId },
          { eventCode: AUDIT_EVENT_CODES.VAN_LOAD_ITEM_RETURNED },
        );
      }

      return { ok: true, docNo, transferId, returnedItems: prepared.length, totalCost, allocations };
    });
  }
}

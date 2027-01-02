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
import { cleanupDuplicateVanLocations } from './van-orphan-location.helper';
import { allocateVehicleReturnToPermits, allocationMarkers } from './van-load-return-allocation.helper';
import {
  assertNoPendingRepApprovals,
  countPendingRepApprovals,
} from './van-trip-lifecycle/assert-no-pending-trip-approvals.slice';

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

  private async queryLocationNonZeroStock(
    tenantId: string,
    locationId: number,
  ): Promise<Array<{ productId: number; productName: string; qty: number; costPrice: number; retailPrice: number }>> {
    return this.anyDb
      .selectFrom('product_location_stock as pls')
      .innerJoin('products as p', (join: { onRef: (a: string, op: string, b: string) => unknown }) =>
        (join.onRef('p.id', '=', 'pls.product_id') as { onRef: (a: string, op: string, b: string) => unknown }).onRef(
          'p.tenant_id',
          '=',
          'pls.tenant_id',
        ),
      )
      .select([
        'p.id as productId',
        'p.name as productName',
        sql<number>`cast(coalesce(pls.qty, 0) as numeric)`.as('qty'),
        sql<number>`cast(coalesce(p.cost_price, 0) as numeric)`.as('costPrice'),
        sql<number>`cast(coalesce(p.retail_price, 0) as numeric)`.as('retailPrice'),
      ])
      .where('pls.location_id', '=', locationId)
      .where('pls.tenant_id', '=', tenantId)
      .where(sql<boolean>`cast(pls.qty as numeric) <> 0`)
      .orderBy('p.name', 'asc')
      .execute();
  }

  async listVehicleStock(tenantId: string) {
    // INV-VAN-DUPLICATE-WAREHOUSE-CLEANUP: opening vehicle stock safely
    // deactivates clean unpointed duplicate warehouses (never with stock/history).
    await cleanupDuplicateVanLocations(this.anyDb, tenantId);
    const alertDaysSetting = await this.anyDb
      .selectFrom('settings')
      .select(['value'])
      .where('tenant_id', '=', tenantId)
      .where('key', '=', 'van_deferred_count_alert_days')
      .executeTakeFirst()
      .catch(() => null);
    const parsedAlertDays = Number(alertDaysSetting?.value);
    const alertThresholdDays =
      Number.isFinite(parsedAlertDays) && parsedAlertDays >= 1 ? Math.min(30, Math.floor(parsedAlertDays)) : 2;
    const nowMs = Date.now();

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
        'dr.is_active as repActive',
        sql<string>`coalesce(loc.name, '')`.as('vanLocationName'),
        sql<string>`coalesce(fv.plate_number, '')`.as('fleetPlate'),
      ])
      .where('dr.tenant_id', '=', tenantId)
      .where((eb: any) => eb.or([eb('dr.is_van_rep', '=', true), eb('dr.van_location_id', 'is not', null)]))
      .orderBy('dr.is_active', 'desc')
      .orderBy('dr.name', 'asc')
      .execute();

    const vehicles: any[] = [];
    const seenLocations = new Set<number>();
    for (const rep of reps) {
      // One card per vehicle warehouse: two reps pointing at the
      // same van location (or an inactive rep still holding goods)
      // must not duplicate or hide the vehicle. Active rep wins.
      const locKey = rep.vanLocationId ? Number(rep.vanLocationId) : null;
      if (locKey) {
        if (seenLocations.has(locKey)) continue;
        seenLocations.add(locKey);
      }
      const repId = Number(rep.repId);
      const vanLocationId = rep.vanLocationId ? Number(rep.vanLocationId) : null;
      const [openTrip, pendingDeferredTrips, allNonZeroItems] = await Promise.all([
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
          .select(['id', 'van_location_id', 'stock_count_deferred_at', 'stock_count_snapshot', 'source_warehouse_id'])
          .where('tenant_id', '=', tenantId)
          .where('rep_id', '=', repId)
          .where('stock_count_deferred_at', 'is not', null)
          .where('stock_count_resolved_at', 'is', null)
          .orderBy('id', 'desc')
          .execute()
          .catch(() => []),
        vanLocationId ? this.queryLocationNonZeroStock(tenantId, vanLocationId) : Promise.resolve([]),
      ]);
      const items = allNonZeroItems.filter((i) => Number(i.qty || 0) > 0);
      const pendingDeferred = pendingDeferredTrips[0] || null;
      const pendingCounts = await countPendingRepApprovals(
        this.anyDb,
        tenantId,
        repId,
        openTrip ? Number(openTrip.id) : null,
      );
      // Cumulative parity with resolveDeferredStockCount: expected is the
      // union of every unresolved trip's snapshot + current non-zero stock
      // on the vehicle, priced at current live qty (0 if sold out).
      let deferredItems: { productId: number; productName: string; expectedQty: number }[] = [];
      if (pendingDeferred) {
        const snapshotById = new Map<number, { productId: number; productName?: string }>();
        for (const t of [...pendingDeferredTrips].reverse()) {
          const rows: Array<{ productId: number; productName?: string }> =
            typeof t.stock_count_snapshot === 'string'
              ? JSON.parse(t.stock_count_snapshot)
              : t.stock_count_snapshot || [];
          for (const r of rows) snapshotById.set(Number(r.productId), r);
        }
        const deferredLocId = pendingDeferred.van_location_id ? Number(pendingDeferred.van_location_id) : vanLocationId;
        const deferredLocStock =
          deferredLocId && deferredLocId !== vanLocationId
            ? await this.queryLocationNonZeroStock(tenantId, deferredLocId)
            : allNonZeroItems;
        const currentById = new Map(deferredLocStock.map((r) => [Number(r.productId), r]));
        deferredItems = [...new Set([...snapshotById.keys(), ...currentById.keys()])]
          .map((productId) => {
            const cur = currentById.get(productId);
            const snap = snapshotById.get(productId);
            return {
              productId,
              productName: String(cur?.productName || snap?.productName || ''),
              expectedQty: Number(cur?.qty || 0),
            };
          })
          .sort((a, b) => a.productName.localeCompare(b.productName, 'ar') || a.productId - b.productId);
      }
      // Inactive rep with an empty vehicle and nothing pending
      // is history, not a vehicle to manage — keep the list clean.
      const repActive = rep.repActive !== false && rep.repActive !== 0;
      if (!repActive && items.length === 0 && !pendingDeferred && !openTrip) continue;
      vehicles.push({
        repId,
        repName: String(rep.repName || ''),
        repActive,
        vehiclePlate: String(rep.fleetPlate || rep.vehiclePlate || ''),
        vanLocationId,
        vanLocationName: String(rep.vanLocationName || ''),
        openTrip: openTrip
          ? { tripId: Number(openTrip.id), openedAt: openTrip.opened_at ? String(openTrip.opened_at) : null }
          : null,
        pendingApprovals: {
          returns: pendingCounts.pendingReturns,
          swaps: pendingCounts.pendingSwaps,
        },
        pendingDeferredCount: pendingDeferred
          ? (() => {
              const deferredAtStr = String(pendingDeferred.stock_count_deferred_at);
              const deferredMs = Date.parse(deferredAtStr);
              const deferredAgeDays = Number.isFinite(deferredMs)
                ? Math.max(0, Math.floor((nowMs - deferredMs) / 86_400_000))
                : 0;
              return {
                tripId: Number(pendingDeferred.id),
                deferredAt: deferredAtStr,
                deferredAgeDays,
                isOverdue: deferredAgeDays >= alertThresholdDays,
                alertThresholdDays,
                sourceWarehouseId: pendingDeferred.source_warehouse_id
                  ? Number(pendingDeferred.source_warehouse_id)
                  : null,
                items: deferredItems,
              };
            })()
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
      items?: { productId: number; qty: number }[];
      returnAll?: boolean;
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
    const returnAll = payload.returnAll === true;
    let lines = [...byProduct.entries()]
      .map(([productId, qty]) => ({ productId, qty }))
      .sort((a, b) => a.productId - b.productId);
    if (!warehouseId || (!returnAll && lines.length === 0)) {
      throw new AppError('يرجى اختيار المخزن وتحديد كمية إرجاع أكبر من صفر لصنف واحد على الأقل', 'INVALID_RETURN', 400);
    }
    if (!String(payload.supervisorPassword || '').trim()) {
      throw new AppError('يرجى إدخال كلمة مرور المشرف لتأكيد الإرجاع', 'SUPERVISOR_PASSWORD_REQUIRED', 400);
    }
    const clientTxId = String(payload.clientTxId || '').trim();
    const marker = clientTxId ? `[van-vehicle-stock-return:${clientTxId}]` : '';
    // Password FIRST: a duplicate probe must never answer before
    // the supervisor proves who they are.
    const authorized = await authorizeManagerSecret(this.db, auth, payload.supervisorPassword);

    return await this.db.transaction().execute(async (trx) => {
      const trxAny: Kysely<any> = trx;
      if (marker) {
        // Serialize identical retries, then re-check INSIDE the tx:
        // two concurrent requests with one clientTxId produce one
        // document. LIKE wildcards in the id are escaped so a
        // crafted id cannot match another return's marker.
        await sql`SELECT pg_advisory_xact_lock(hashtext(${'van-vehicle-return:' + tenantId + ':' + clientTxId}))`.execute(
          trx,
        );
        const escaped = marker.replace(/[\\%_]/g, (c) => '\\' + c);
        const prior = await trxAny
          .selectFrom('stock_transfers')
          .select(['id', 'doc_no'])
          .where('tenant_id', '=', tenantId)
          .where(sql<boolean>`note LIKE ${'%' + escaped + '%'} ESCAPE '\\'`)
          .executeTakeFirst();
        if (prior) {
          return { ok: true, docNo: prior.doc_no, transferId: Number(prior.id), duplicate: true };
        }
      }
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
        .select(['id', 'settlement_status'])
        .where('tenant_id', '=', tenantId)
        .where('rep_id', '=', repId)
        .where('status', '=', 'open')
        .orderBy('id', 'desc')
        .forUpdate()
        .executeTakeFirst();
      // INV-VAN-VEHICLE-RETURN-ANYTIME: return allowed mid-trip too;
      // open trip loaded_amount reduced below by retail value. But
      // once the rep submitted settlement, the supervisor is
      // reviewing frozen numbers — goods return waits for receipt
      // confirmation (or returning the shift to the rep).
      if (openTrip && openTrip.settlement_status === 'submitted_by_rep') {
        throw new AppError(
          'الرحلة قيد مراجعة التصفية حالياً — يرجى تأكيد الاستلام أو إعادة الوردية للمندوب قبل إرجاع بضاعة السيارة.',
          'VAN_SETTLEMENT_SUBMITTED_RETURN_LOCKED',
          409,
        );
      }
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
          'يوجد جرد صباحي معلّق على هذه السيارة — يرجى إنهاء الجرد أولاً وتحديد مصير البضاعة من نفس الشاشة.',
          'VAN_DEFERRED_COUNT_PENDING',
          409,
        );
      }
      // A field return / damaged swap still pending_approval for
      // this rep would, once approved, move stock and money
      // against a vehicle already emptied and journalled here —
      // the supervisor decides those first (same gate settlement
      // uses, rep-scoped so it also holds with no open trip).
      await assertNoPendingRepApprovals(trxAny, tenantId, repId, openTrip ? Number(openTrip.id) : null);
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

      if (returnAll) {
        // Unlocked peek ONLY to name the products: the canonical
        // lock order (applyStockDelta) is products first, then
        // product_location_stock. Locking vehicle stock here —
        // before products — deadlocks against a concurrent sale
        // or load touching the same items. Quantities are taken
        // from the locked re-read below, never from this peek.
        const current = await trxAny
          .selectFrom('product_location_stock')
          .select(['product_id'])
          .where('location_id', '=', vanLocationId)
          .where('tenant_id', '=', tenantId)
          .where(sql<boolean>`cast(qty as numeric) > 0`)
          .orderBy('product_id', 'asc')
          .execute();
        lines = current.map((r: any) => ({ productId: Number(r.product_id), qty: 0 }));
        if (lines.length === 0) {
          throw new AppError('السيارة فارغة حالياً — لا توجد بضاعة لإرجاعها إلى المخزن.', 'VAN_VEHICLE_EMPTY', 409);
        }
      }
      const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, tenantId));
      // 1) Lock every product first, ascending productId (lines
      // are already sorted; return-all peek is ordered too).
      const productsById = new Map<number, any>();
      for (const line of lines) {
        const prod = await trxAny
          .selectFrom('products')
          .select(['id', 'name', 'cost_price', 'retail_price'])
          .where('id', '=', line.productId)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();
        if (!prod) throw new AppError(`الصنف رقم #${line.productId} غير موجود في النظام`, 'PRODUCT_NOT_FOUND', 404);
        productsById.set(line.productId, prod);
      }
      // 2) Then re-read vehicle stock under lock, same order.
      // Return-all quantities come from THIS read: whatever is
      // on the vehicle once the locks are held is what returns.
      const stockByProductId = new Map<number, number>();
      const stockRows = await trxAny
        .selectFrom('product_location_stock')
        .select(['product_id', 'qty'])
        .where('location_id', '=', vanLocationId)
        .where('tenant_id', '=', tenantId)
        .where(
          'product_id',
          'in',
          lines.map((l) => l.productId),
        )
        .orderBy('product_id', 'asc')
        .forUpdate()
        .execute();
      for (const row of stockRows) {
        stockByProductId.set(Number(row.product_id), Number(Number(row.qty || 0).toFixed(3)));
      }
      if (returnAll) {
        lines = lines
          .map((line) => ({ productId: line.productId, qty: stockByProductId.get(line.productId) || 0 }))
          .filter((line) => line.qty > 0);
        if (lines.length === 0) {
          throw new AppError('السيارة فارغة حالياً — لا توجد بضاعة لإرجاعها إلى المخزن.', 'VAN_VEHICLE_EMPTY', 409);
        }
      }
      let totalCost = 0;
      let totalRetail = 0;
      const prepared: { productId: number; productName: string; qty: number; unitCost: number }[] = [];
      for (const line of lines) {
        const prod = productsById.get(line.productId);
        const onVanQty = stockByProductId.get(line.productId) || 0;
        if (line.qty > onVanQty) {
          throw new AppError(
            onVanQty > 0
              ? `تعذر إرجاع ${line.qty} من «${prod.name || line.productId}» — الرصيد المتاح على السيارة هو ${onVanQty} فقط.`
              : `الصنف «${prod.name || line.productId}» غير متوفر في رصيد السيارة ولا يمكن إرجاعه إلى المخزن.`,
            onVanQty > 0 ? 'RETURN_QTY_EXCEEDS_VAN_STOCK' : 'ITEM_NOT_IN_VEHICLE',
            400,
          );
        }
        // Cost is products.cost_price — the same single source
        // loading, the deferred morning count and settlement
        // price vehicle goods from. Batch unit_cost never
        // reprices the return (batches still travel back below
        // and a batch shortfall still warns).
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

      const batchWarnings: { productId: number; productName: string; qty: number; batchMovedQty: number }[] = [];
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
        const pharmacyMoved = await moveVanPharmacyBatchesHelper(
          trx,
          { tenantId, accountId },
          line.productId,
          line.qty,
          vanLocationId,
          warehouseId,
        );
        const genericMoved =
          pharmacyMoved >= line.qty
            ? 0
            : await moveVanInventoryBatches(
                trx,
                { tenantId, accountId },
                line.productId,
                Number((line.qty - pharmacyMoved).toFixed(3)),
                vanLocationId,
                warehouseId,
              );
        const batchMovedQty = Number((pharmacyMoved + genericMoved).toFixed(3));
        if (batchMovedQty < line.qty) {
          // Only warn when the product actually tracks batches;
          // expired/short batch cover must not pass silently.
          let tracksBatches = false;
          for (const table of ['inventory_batches', 'pharmacy_batches']) {
            try {
              const row = await trxAny
                .selectFrom(table)
                .select('id')
                .where('tenant_id', '=', tenantId)
                .where('product_id', '=', line.productId)
                .limit(1)
                .executeTakeFirst();
              if (row) tracksBatches = true;
            } catch {
              /* table absent */
            }
          }
          if (tracksBatches) {
            batchWarnings.push({
              productId: line.productId,
              productName: line.productName,
              qty: line.qty,
              batchMovedQty,
            });
          }
        }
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

      return { ok: true, docNo, transferId, returnedItems: prepared.length, totalCost, allocations, batchWarnings };
    });
  }
}

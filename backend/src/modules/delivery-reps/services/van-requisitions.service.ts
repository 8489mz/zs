import { Inject, Injectable } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { generateDailySequenceNumber } from './van-common.util';
import {
  computeLocationAvailability,
  computeStockDriftQty,
  computeVanLoadAvailableQty,
} from '../../../common/utils/location-stock-ledger';
import {
  assertVanLoadItemsWithinAvailable,
  queryReservedHoldsGrouped,
  reservedHoldsFor,
  summarizeProductBalances,
} from './van-load-availability.helper';
import { findLoadRequisitionByClientTxId } from './van-client-tx-idempotency.helper';
import {
  assertVanLoadBranchScope,
  assertVanLoadSourceLocation,
  getDriverWarehouses,
  resolveDefaultVanLoadWarehouseId,
  resolveRepBranchId,
  VAN_LOAD_SOURCE_LOCATION_TYPES,
} from './van-requisitions-driver-warehouses.helper';
import {
  collectPackagingUnits,
  deriveCartonBreakdown,
  pickDefaultPackagingUnit,
  type PackagingUnit,
} from '../../../common/utils/packaging-units.util';
import { normalizeLoadItems } from './van-load-packaging.helper';
import { normalizeSaleUnitName } from '../../../common/utils/sale-unit-multiplier.engine';
import { getDriverAvailableProducts } from './van-driver-available-products.helper';
import { unallocatePreSalesOrders } from './van-pre-sales/pre-sales-load-dispatch';

@Injectable()
export class VanRequisitionsService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  private get anyDb(): any {
    return this.db;
  }

  // INV-VAN-LOAD-QTY-AVAILABILITY-GATE: see van-load-availability.helper.
  private async assertLoadItemsWithinAvailable(
    dbHandle: any,
    tenantId: string,
    accountId: string,
    items: { productId: number; qty: number; sourceWarehouseId?: number }[],
    resolveWarehouseId: (item: { productId: number; qty: number; sourceWarehouseId?: number }) => number,
  ): Promise<void> {
    return assertVanLoadItemsWithinAvailable(dbHandle, tenantId, accountId, items, resolveWarehouseId);
  }

  async submitLoadRequisition(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: {
      sourceWarehouseId?: number;
      items: Array<{
        productId: number;
        qty: number;
        sourceWarehouseId?: number;
        sourceWarehouseName?: string;
        cartons?: number;
        pieces?: number;
        cartonMultiplier?: number;
        packagingUnitName?: string;
        unitName?: string;
        isWeight?: boolean;
        packingText?: string;
        [key: string]: any;
      }>;
      notes?: string;
      customerId?: number;
      allowMultiplePending?: boolean;
      clientTxId?: string;
      /** Staff user submitting for the rep (admin funnel); binds branch scope for an unbound rep. */
      executingUserId?: number;
    },
  ) {
    if (!payload.items || !payload.items.length) {
      throw new AppError('يجب تحديد صنف واحد على الأقل لطلب التحميل', 'EMPTY_LOAD_ITEMS', 400);
    }

    // Optional customer tag must name a real tenant customer.
    let taggedCustomerId: number | null = null;
    if (payload.customerId != null && Number(payload.customerId) > 0) {
      const customer = await this.anyDb
        .selectFrom('customers')
        .select(['id'])
        .where('id', '=', Number(payload.customerId))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!customer) {
        throw new AppError('العميل المحدد لطلب التحميل غير موجود', 'LOAD_CUSTOMER_NOT_FOUND', 400);
      }
      taggedCustomerId = Number(customer.id);
    }

    // INV-VAN-OFFLINE-PAYLOAD-PARITY: a retry replays the original
    // permit BEFORE the single-pending check below — the original
    // is itself the pending permit, so re-validating a true retry
    // would refuse it instead of confirming it. The database
    // column is the authority (unique per tenant, migration
    // 2040000000361); a concurrent race rolls back on that index
    // and the next retry replays here.
    if (payload.clientTxId) {
      const existingReq = await findLoadRequisitionByClientTxId(this.anyDb, tenantId, payload.clientTxId);
      if (existingReq) {
        return { ok: true, docNo: existingReq.doc_no, requisitionId: Number(existingReq.id) };
      }
    }

    // INV-VAN-MULTIPLE-PENDING-LOAD-REQUESTS: a rep may keep several
    // pending load/pre-sales requests (different customers/times);
    // a new request never requires cancelling an older pending one.
    // Idempotent retries still replay via clientTxId above.

    // Package 3 slice C: the default source is the first OPERATIONAL
    // warehouse (the shared whitelist) — previously "first active
    // non-van location", which could default a permit onto a
    // damaged/quarantine/in_transit location. Every effective source
    // (explicit top-level, else per-item, else this default) is
    // asserted before the availability gate, so an impossible source
    // is refused by name instead of surfacing as a stock shortage.
    // P1-24: validate/recompute the carton breakdown server-side
    // before the availability gate reads qty and before anything
    // is stored — the stored requested/approved JSON then carries
    // server numbers only.
    payload = { ...payload, items: await normalizeLoadItems(this.anyDb, tenantId, payload.items) };

    // Branch-aware default: a bound rep defaults to his branch's
    // warehouse (then central), never another branch's.
    const defaultWhId = (await resolveDefaultVanLoadWarehouseId(this.anyDb, tenantId, repId)) || undefined;

    const explicitSourceId =
      payload.sourceWarehouseId && Number(payload.sourceWarehouseId) > 0 ? Number(payload.sourceWarehouseId) : null;
    const effectiveSourceIds = new Set<number>();
    for (const item of payload.items) {
      const sourceId = explicitSourceId ?? (item.sourceWarehouseId ? Number(item.sourceWarehouseId) : defaultWhId);
      if (!sourceId) {
        throw new AppError(
          'لا يوجد مخزن تشغيلي نشط (فرع أو مخزن داخلي أو خارجي) لتحميل السيارة منه',
          'INVALID_SOURCE_WAREHOUSE',
          400,
        );
      }
      effectiveSourceIds.add(sourceId);
    }
    const repBranchId = await resolveRepBranchId(this.anyDb, tenantId, repId);
    for (const sourceId of effectiveSourceIds) {
      const source = await assertVanLoadSourceLocation(this.anyDb, tenantId, sourceId, repBranchId);
      await assertVanLoadBranchScope(this.anyDb, tenantId, repId, source.branchId, payload.executingUserId);
    }

    // INV-VAN-LOAD-QTY-AVAILABILITY-GATE: refuse an impossible qty
    // before any permit row is written — the same canonical
    // available the dispatch pre-check enforces, resolved per line
    // to its own source warehouse (explicit top-level warehouse,
    // per-item warehouse, or the default warehouse).
    await this.assertLoadItemsWithinAvailable(this.anyDb, tenantId, accountId, payload.items, (it) =>
      Number(payload.sourceWarehouseId || it.sourceWarehouseId || defaultWhId),
    );

    // If sourceWarehouseId is explicitly specified, all items belong to this warehouse:
    if (payload.sourceWarehouseId && Number(payload.sourceWarehouseId) > 0) {
      const sourceWarehouseId = Number(payload.sourceWarehouseId);
      // INV-SEQUENCE-NUMBER-FAIL-CLOSED: the insert, the locked MAX+1
      // numbering, and the rename run in one transaction, so a crash
      // rolls the TMP row back with the number instead of leaving a
      // TMP-REQ row, and the advisory lock is held across the read.
      return await this.db.transaction().execute(async (trx) => {
        const trxAny = trx;
        const tempDocNo = `TMP-REQ-${Date.now()}`;
        const [inserted] = await trxAny
          .insertInto('van_load_requisitions')
          .values({
            tenant_id: tenantId,
            account_id: accountId,
            doc_no: tempDocNo,
            rep_id: repId,
            source_warehouse_id: sourceWarehouseId,
            status: 'pending',
            requested_items: JSON.stringify(payload.items.map((it) => ({ ...it, sourceWarehouseId }))),
            approved_items: JSON.stringify(payload.items.map((it) => ({ ...it, sourceWarehouseId }))),
            notes: payload.notes || null,
            customer_id: taggedCustomerId,
            ...(payload.clientTxId ? { client_tx_id: payload.clientTxId } : {}),
          })
          .returning(['id'])
          .execute();

        const requisitionId = Number(inserted.id);
        const docNo = await generateDailySequenceNumber(
          trxAny,
          this.db,
          'van_load_requisitions',
          'doc_no',
          'REQ',
          tenantId,
        );
        await trxAny
          .updateTable('van_load_requisitions')
          .set({ doc_no: docNo })
          .where('id', '=', requisitionId)
          .where('tenant_id', '=', tenantId)
          .execute();

        return { ok: true, docNo, requisitionId };
      });
    }

    // Otherwise (e.g. driver submitted across all warehouses), group items by their source warehouse
    const itemsByWarehouse = new Map<number, typeof payload.items>();
    for (const item of payload.items) {
      const whId = item.sourceWarehouseId ? Number(item.sourceWarehouseId) : Number(defaultWhId);
      const list = itemsByWarehouse.get(whId) || [];
      list.push({ ...item, sourceWarehouseId: whId });
      itemsByWarehouse.set(whId, list);
    }

    // INV-VAN-OFFLINE-PAYLOAD-PARITY: only the FIRST permit of a
    // multi-warehouse split carries the client_tx_id (the rest
    // store NULL), so the per-tenant unique index holds and a
    // retry replays that first permit.
    let clientTxIdPending = payload.clientTxId;
    const createdDocNos: string[] = [];
    let firstRequisitionId = 0;
    const allRequisitionIds: number[] = [];

    for (const [whId, groupItems] of itemsByWarehouse.entries()) {
      // INV-SEQUENCE-NUMBER-FAIL-CLOSED: one transaction per warehouse
      // group, covering the insert, the locked numbering, and the rename.
      const created = await this.db.transaction().execute(async (trx) => {
        const trxAny = trx;
        const tempDocNo = `TMP-REQ-${Date.now()}-${whId}`;
        const [inserted] = await trxAny
          .insertInto('van_load_requisitions')
          .values({
            tenant_id: tenantId,
            account_id: accountId,
            doc_no: tempDocNo,
            rep_id: repId,
            source_warehouse_id: whId,
            status: 'pending',
            requested_items: JSON.stringify(groupItems),
            approved_items: JSON.stringify(groupItems),
            notes: payload.notes || null,
            customer_id: taggedCustomerId,
            ...(clientTxIdPending ? { client_tx_id: clientTxIdPending } : {}),
          })
          .returning(['id'])
          .execute();

        const requisitionId = Number(inserted.id);
        const docNo = await generateDailySequenceNumber(
          trxAny,
          this.db,
          'van_load_requisitions',
          'doc_no',
          'REQ',
          tenantId,
        );
        await trxAny
          .updateTable('van_load_requisitions')
          .set({ doc_no: docNo })
          .where('id', '=', requisitionId)
          .where('tenant_id', '=', tenantId)
          .execute();

        return { requisitionId, docNo };
      });

      clientTxIdPending = undefined;
      if (!firstRequisitionId) firstRequisitionId = created.requisitionId;
      allRequisitionIds.push(created.requisitionId);
      createdDocNos.push(created.docNo);
    }

    return {
      ok: true,
      docNo: createdDocNos.join('، '),
      requisitionId: firstRequisitionId,
      requisitionIds: allRequisitionIds,
    };
  }

  async listLoadRequisitions(tenantId: string, filters: { status?: string; repId?: number } = {}) {
    let q = this.anyDb
      .selectFrom('van_load_requisitions as vlr')
      .leftJoin('delivery_representatives as dr', (join: any) =>
        join.onRef('dr.id', '=', 'vlr.rep_id').onRef('dr.tenant_id', '=', 'vlr.tenant_id'),
      )
      .leftJoin('stock_locations as src', (join: any) =>
        join.onRef('src.id', '=', 'vlr.source_warehouse_id').onRef('src.tenant_id', '=', 'vlr.tenant_id'),
      )
      .leftJoin('users as u', (join: any) =>
        join.onRef('u.id', '=', 'vlr.reviewed_by').onRef('u.tenant_id', '=', 'vlr.tenant_id'),
      )
      .leftJoin('customers as cust', (join: any) =>
        join.onRef('cust.id', '=', 'vlr.customer_id').onRef('cust.tenant_id', '=', 'vlr.tenant_id'),
      )
      .select([
        'vlr.id',
        'vlr.doc_no as docNo',
        'vlr.rep_id as repId',
        sql<string>`coalesce(dr.name, '')`.as('repName'),
        sql<string>`coalesce(
          dr.vehicle_plate,
          (SELECT fv.plate_number 
           FROM fleet_vehicle_drivers fvd 
           JOIN fleet_vehicles fv ON fv.id = fvd.vehicle_id AND fv.tenant_id = fvd.tenant_id
           WHERE fvd.rep_id = vlr.rep_id AND fvd.tenant_id = vlr.tenant_id AND fv.tenant_id = ${tenantId} AND fvd.is_active = true 
           ORDER BY fvd.id DESC LIMIT 1),
          (SELECT fv2.plate_number 
           FROM fleet_vehicles fv2 
           WHERE fv2.assigned_rep_id = vlr.rep_id AND fv2.tenant_id = vlr.tenant_id AND fv2.tenant_id = ${tenantId} 
           ORDER BY fv2.id DESC LIMIT 1),
          ''
        )`.as('vehiclePlate'),
        'vlr.source_warehouse_id as sourceWarehouseId',
        sql<string>`coalesce(src.name, '')`.as('sourceWarehouseName'),
        'vlr.status',
        'vlr.requested_items as requestedItems',
        'vlr.approved_items as approvedItems',
        'vlr.notes',
        'vlr.customer_id as customerId',
        sql<string>`coalesce(cust.name, '')`.as('customerName'),
        'vlr.rejection_reason as rejectionReason',
        'vlr.trip_id as tripId',
        sql<string>`coalesce(u.username, '')`.as('reviewedByName'),
        'vlr.reviewed_at as reviewedAt',
        'vlr.created_at as createdAt',
      ])
      .where('vlr.tenant_id', '=', tenantId);

    if (filters.status) q = q.where('vlr.status', '=', filters.status);
    if (filters.repId) q = q.where('vlr.rep_id', '=', filters.repId);

    const rows = await q.orderBy('vlr.id', 'desc').limit(50).execute();

    const allProductIds = new Set<number>();
    const safeItems = (raw: any, fallback: any[] = []): any[] => {
      try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return Array.isArray(parsed) ? parsed : fallback;
      } catch {
        return fallback;
      }
    };
    const parsedRows = rows.map((r: any) => {
      const req = safeItems(r.requestedItems);
      const app = safeItems(r.approvedItems, req);
      req.forEach((it: any) => allProductIds.add(Number(it.productId)));
      app.forEach((it: any) => allProductIds.add(Number(it.productId)));
      return { ...r, requestedItems: req, approvedItems: app };
    });

    if (allProductIds.size > 0) {
      const pids = Array.from(allProductIds);
      const reservedHoldsByProduct = await queryReservedHoldsGrouped(this.anyDb, tenantId, pids);
      const prods = await this.anyDb
        .selectFrom('products')
        .select([
          'id',
          'name',
          'barcode',
          'retail_price as retailPrice',
          'stock_qty as stockQty',
          'reserved_qty as reservedQty',
        ])
        .where('id', 'in', pids)
        .where('tenant_id', '=', tenantId)
        .execute();
      const prodMap = new Map<number, any>();
      prods.forEach((p: any) => prodMap.set(Number(p.id), p));

      const unitRows = await this.anyDb
        .selectFrom('product_units')
        .select(['product_id', 'name', 'multiplier', 'is_base_unit', 'is_sale_unit_default'])
        .where('tenant_id', '=', tenantId)
        .where('product_id', 'in', pids)
        .orderBy('multiplier', 'desc')
        .execute();

      const unitsMap = new Map<
        number,
        {
          baseUnitName: string;
          packagingUnit?: { name: string; multiplier: number };
          packagingUnits: PackagingUnit[];
          isWeight: boolean;
        }
      >();

      for (const u of unitRows) {
        const pid = Number(u.product_id);
        let entry = unitsMap.get(pid);
        if (!entry) {
          entry = { baseUnitName: 'قطعة', isWeight: false, packagingUnits: [] };
          unitsMap.set(pid, entry);
        }
        const mult = Number(u.multiplier || 1);
        const name = (u.name || '').trim();
        const isBase = Boolean(u.is_base_unit) || mult === 1;

        if (isBase) {
          entry.baseUnitName = name || 'قطعة';
          const lower = name.toLowerCase();
          if (
            lower.includes('كجم') ||
            lower.includes('كيلو') ||
            lower.includes('جرام') ||
            lower.includes('جم') ||
            lower.includes('طن') ||
            lower.includes('kg') ||
            lower.includes('gram')
          ) {
            entry.isWeight = true;
          }
        } else if (mult > 1) {
          // INV-VAN-PACKAGING-UNITS-ALL: keep every packaging level;
          // the legacy single unit is derived after the loop.
          entry.packagingUnits.push({
            name: name || 'كرتونة',
            multiplier: mult,
            isSaleUnitDefault: Boolean(u.is_sale_unit_default),
          });
        }
      }

      for (const entry of unitsMap.values()) {
        entry.packagingUnits = collectPackagingUnits(entry.packagingUnits);
        entry.packagingUnit = pickDefaultPackagingUnit(entry.packagingUnits);
      }

      for (const r of parsedRows) {
        // INV-VAN-LOAD-AVAILABLE-QTY (F10): the review list shows the
        // same canonical available as the form and the dispatch
        // pre-check — SOURCE ROW on-hand minus reserved, capped by
        // the global leg; pool and drift are never loadable. The
        // balance rows are read for every location (not just the
        // source) so the signed drift figure matches the ledger.
        const balances = await this.anyDb
          .selectFrom('product_location_stock')
          .select(['product_id', 'location_id', 'branch_id', 'qty', 'reserved_qty'])
          .where('product_id', 'in', pids)
          .where('tenant_id', '=', tenantId)
          .execute();
        const balanceByProduct = summarizeProductBalances(balances);

        const enrichItem = (it: any) => {
          const pid = Number(it.productId);
          const p = prodMap.get(pid);
          const uInfo = unitsMap.get(pid);
          // P1-24: the stored packaging claim only SELECTS among the
          // verified levels; name/multiplier/base/weight all come
          // from product_units, and the breakdown below is recomputed
          // from qty — a stored packingText is never echoed back.
          const claimedPackName = normalizeSaleUnitName(it.packagingUnitName || it.packagingUnit?.name);
          const claimedPackMultiplier = Number(it.cartonMultiplier || it.packagingUnit?.multiplier || 0);
          const packUnit =
            (uInfo?.packagingUnits || []).find(
              (u) =>
                (claimedPackName && normalizeSaleUnitName(u.name) === claimedPackName) ||
                (claimedPackMultiplier > 1 && u.multiplier === claimedPackMultiplier),
            ) || uInfo?.packagingUnit;
          const baseName = uInfo?.baseUnitName || it.unitName || 'قطعة';
          const isWeight = uInfo
            ? Boolean(uInfo.isWeight)
            : Boolean(it.isWeight ?? /كجم|كيلو|جرام|جم|وزن|kg/i.test(p?.name || ''));

          // Canonical available at the source warehouse (same function
          // the form and the dispatch pre-check read).
          const bal = balanceByProduct.get(pid);
          const whBal = bal?.byWarehouse.get(Number(r.sourceWarehouseId));
          const globalStock = Number(p?.stockQty || 0);
          const globalReserved = Number(p?.reservedQty || 0);
          const driftQty = computeStockDriftQty(globalStock, bal?.locatedSum || 0);
          const warehouseAvailQty = computeVanLoadAvailableQty(
            computeLocationAvailability({
              locationQty: whBal?.qty || 0,
              locationReserved: whBal?.reservedQty || 0,
              unassignedQty: bal?.unassignedQty || 0,
              unassignedReserved: bal?.unassignedReserved || 0,
              globalStock,
              globalReserved,
              poolExcluded: true,
            }),
          );

          const qty = Number(it.qty || 0);
          const breakdown = deriveCartonBreakdown(qty, packUnit, baseName, isWeight);
          const cartons = breakdown.cartons;
          const pieces = breakdown.pieces;
          const packingText = breakdown.packingText;

          return {
            ...it,
            productName: p?.name || `صنف #${pid}`,
            barcode: p?.barcode || '',
            retailPrice: Number(p?.retailPrice || 0),
            warehouseAvailQty,
            onHandQty: whBal?.qty || 0,
            reservedQty: whBal?.reservedQty || 0,
            driftQty,
            reservedHolds: reservedHoldsFor(reservedHoldsByProduct, pid, Number(r.sourceWarehouseId)),
            unitName: baseName,
            packagingUnit: packUnit,
            packagingUnitName: packUnit?.name,
            cartonMultiplier: packUnit?.multiplier,
            packagingUnits: uInfo?.packagingUnits || [],
            isWeight,
            cartons,
            pieces,
            packingText,
          };
        };

        r.requestedItems = r.requestedItems.map(enrichItem);
        r.approvedItems = r.approvedItems.map(enrichItem);
      }
    }

    // INV-VAN-LOAD-REVERSAL-DOCUMENT: quantities already returned to
    // the warehouse through linked reversal documents, per permit
    // and product — the preview shows them beside the loaded qty so
    // the supervisor sees what remains returnable. The permit row
    // itself is never rewritten.
    try {
      const reversalRows = await this.anyDb
        .selectFrom('stock_transfer_items as sti')
        .innerJoin('stock_transfers as st', (join: any) =>
          join.onRef('st.id', '=', 'sti.transfer_id').onRef('st.tenant_id', '=', 'sti.tenant_id'),
        )
        .select(['sti.product_id as productId', 'sti.qty as qty', 'st.note as note'])
        .where('sti.tenant_id', '=', tenantId)
        .where('st.status', '=', 'received')
        .where(sql<boolean>`st.note LIKE '%[van-load-reversal:req:%'`)
        .execute();
      const returnedByReq = new Map<number, Map<number, number>>();
      for (const row of reversalRows || []) {
        const match = String(row.note || '').match(/\[van-load-reversal:req:(\d+)\]/);
        if (!match) continue;
        const reqId = Number(match[1]);
        const byProduct = returnedByReq.get(reqId) || new Map<number, number>();
        byProduct.set(Number(row.productId), (byProduct.get(Number(row.productId)) || 0) + Number(row.qty || 0));
        returnedByReq.set(reqId, byProduct);
      }
      for (const r of parsedRows) {
        const byProduct = returnedByReq.get(Number(r.id));
        r.returnedItems = byProduct ? [...byProduct.entries()].map(([productId, qty]) => ({ productId, qty })) : [];
      }
    } catch {
      for (const r of parsedRows) r.returnedItems = [];
    }

    return parsedRows;
  }

  async reviewLoadRequisition(
    tenantId: string,
    requisitionId: number,
    approvedItems: { productId: number; qty: number; sourceWarehouseId?: number }[],
    notes?: string,
    sourceWarehouseId?: number,
    executingUserId?: number,
  ) {
    const req = await this.anyDb
      .selectFrom('van_load_requisitions')
      .select(['id', 'status', 'account_id', 'source_warehouse_id', 'rep_id'])
      .where('id', '=', requisitionId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!req) throw new AppError('طلب التحميل غير موجود', 'REQUISITION_NOT_FOUND', 404);
    if (req.status !== 'pending') {
      throw new AppError('لا يمكن تعديل طلب تمت معالجته بالفعل', 'ALREADY_PROCESSED', 400);
    }

    // Package 3 slice C: the reviewed source (the supervisor's
    // switch when given, else the permit's stored source) and every
    // per-item source that will actually load must be operational
    // warehouses. A warehouse switch rewrites the per-item sources
    // too — dispatch loads each line from its own sourceWarehouseId,
    // so leaving the old per-item source in place would silently
    // load from the warehouse the supervisor just switched away from.
    const reviewedSourceId = Number(sourceWarehouseId || req.source_warehouse_id);
    const effectiveApprovedItems = await normalizeLoadItems(
      this.anyDb,
      tenantId,
      sourceWarehouseId && Number(sourceWarehouseId) > 0
        ? approvedItems.map((it) => ({ ...it, sourceWarehouseId: reviewedSourceId }))
        : approvedItems,
    );
    const reviewSourceIds = new Set<number>([reviewedSourceId]);
    for (const item of effectiveApprovedItems) {
      if (item.sourceWarehouseId) reviewSourceIds.add(Number(item.sourceWarehouseId));
    }
    const reviewRepBranchId = await resolveRepBranchId(this.anyDb, tenantId, Number(req.rep_id));
    for (const sourceId of reviewSourceIds) {
      const source = await assertVanLoadSourceLocation(this.anyDb, tenantId, sourceId, reviewRepBranchId);
      await assertVanLoadBranchScope(this.anyDb, tenantId, Number(req.rep_id), source.branchId, executingUserId);
    }

    // INV-VAN-LOAD-QTY-AVAILABILITY-GATE: the supervisor cannot
    // approve more than the source warehouse can load — the check
    // reads the row's own account and the (possibly new) source
    // warehouse, so a warehouse switch is validated against the new
    // warehouse, not the old one.
    // Pack 4: a consolidated pre-sales permit's goods are held by
    // its own allocated orders' reservation, which the canonical
    // available excludes — credit that hold back for this permit
    // only, or reviewing it would always read as a shortage. Any
    // quantity above the hold still faces the full gate, and a
    // warehouse switch away from the reservation's warehouse gets
    // no credit (the hold lives at the original source).
    const allocatedCredit = new Map<string, number>();
    const allocatedRows = await this.anyDb
      .selectFrom('sales_order_items as soi')
      .innerJoin('sales_orders as so', (join: any) =>
        join.onRef('so.id', '=', 'soi.sales_order_id').onRef('so.tenant_id', '=', 'soi.tenant_id'),
      )
      .select([
        'soi.product_id as productId',
        'soi.reserved_quantity as qty',
        'so.warehouse_location_id as warehouseId',
      ])
      .where('so.tenant_id', '=', tenantId)
      .where('so.load_requisition_id', '=', requisitionId)
      .where('so.status', '=', 'allocated_for_load')
      .where('soi.reserved_quantity', '>', 0)
      .execute()
      .catch(() => []);
    for (const row of allocatedRows || []) {
      const key = `${Number(row.warehouseId || reviewedSourceId)}:${Number(row.productId)}`;
      allocatedCredit.set(key, (allocatedCredit.get(key) || 0) + Number(row.qty || 0));
    }
    const gateItems = effectiveApprovedItems
      .map((it) => {
        const sourceId = Number(it.sourceWarehouseId || reviewedSourceId);
        const credit = allocatedCredit.get(`${sourceId}:${Number(it.productId)}`) || 0;
        return { ...it, qty: Math.max(0, Number(it.qty || 0) - credit) };
      })
      .filter((it) => it.qty > 0);
    await this.assertLoadItemsWithinAvailable(this.anyDb, tenantId, req.account_id, gateItems, (it) =>
      Number(it.sourceWarehouseId || reviewedSourceId),
    );

    const updateSet: any = {
      approved_items: JSON.stringify(effectiveApprovedItems),
      notes: notes || undefined,
      updated_at: sql`NOW()`,
    };
    if (sourceWarehouseId && Number(sourceWarehouseId) > 0) {
      updateSet.source_warehouse_id = Number(sourceWarehouseId);
    }

    // INV-VAN-DISPATCHED-PERMIT-IMMUTABLE: a dispatched permit is never rewritten: the pre-read above is
    // unlocked, so a dispatch landing between it and this write
    // would otherwise have its approved_items/source overwritten.
    // Re-read under lock inside one transaction and flip only a
    // still-pending row, requiring exactly one affected row.
    await this.db.transaction().execute(async (trx) => {
      const trxAny: any = trx;
      const locked = await trxAny
        .selectFrom('van_load_requisitions')
        .select(['id', 'status'])
        .where('id', '=', requisitionId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!locked) throw new AppError('طلب التحميل غير موجود', 'REQUISITION_NOT_FOUND', 404);
      if (locked.status !== 'pending') {
        throw new AppError('لا يمكن تعديل طلب تمت معالجته بالفعل', 'ALREADY_PROCESSED', 400);
      }
      const updated = await trxAny
        .updateTable('van_load_requisitions')
        .set(updateSet)
        .where('id', '=', requisitionId)
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'pending')
        .returning('id')
        .execute();
      if (updated.length !== 1) {
        throw new AppError('لا يمكن تعديل طلب تمت معالجته بالفعل', 'ALREADY_PROCESSED', 400);
      }
    });

    return { ok: true, requisitionId };
  }

  async getRequisitionForDispatch(tenantId: string, requisitionId: number, trx?: any) {
    const q = trx || this.anyDb;
    let query = q
      .selectFrom('van_load_requisitions')
      .selectAll()
      .where('id', '=', requisitionId)
      .where('tenant_id', '=', tenantId);
    if (trx) {
      query = query.forUpdate();
    }
    const req = await query.executeTakeFirst();
    if (!req) throw new AppError('طلب التحميل غير موجود', 'REQUISITION_NOT_FOUND', 404);
    if (req.status !== 'pending') {
      throw new AppError(
        'طلب التحميل تمت معالجته بالفعل',
        req.status === 'dispatched' ? 'ALREADY_DISPATCHED' : 'ALREADY_PROCESSED',
        409,
      );
    }

    const itemsToLoad =
      typeof req.approved_items === 'string'
        ? JSON.parse(req.approved_items)
        : req.approved_items ||
          (typeof req.requested_items === 'string' ? JSON.parse(req.requested_items) : req.requested_items);

    return {
      ...req,
      itemsToLoad,
    };
  }

  async markRequisitionDispatched(
    tenantId: string,
    requisitionId: number,
    tripId: number,
    reviewedByUserId: number,
    trx?: any,
  ) {
    // INV-VAN-TRIP-LOCKED-STATE-RECHECK: the old unconditional update
    // let two concurrent dispatches both mark the same requisition
    // 'dispatched' (and, via approveAndDispatchRequisition, load its
    // stock twice). The status predicate makes the flip atomic: the
    // loser affects zero rows and fails closed instead of re-marking.
    const q = trx || this.anyDb;
    const updated = await q
      .updateTable('van_load_requisitions')
      .set({
        status: 'dispatched',
        trip_id: tripId,
        reviewed_by: reviewedByUserId,
        reviewed_at: sql`NOW()`,
        updated_at: sql`NOW()`,
      })
      .where('id', '=', requisitionId)
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'pending')
      .returning('id')
      .execute();
    if (updated.length !== 1) {
      throw new AppError('طلب التحميل تمت معالجته بالفعل', 'ALREADY_DISPATCHED', 400);
    }
    return { ok: true, requisitionId, tripId };
  }

  async rejectLoadRequisition(
    tenantId: string,
    requisitionId: number,
    rejectionReason: string,
    reviewedByUserId: number,
  ) {
    const req = await this.anyDb
      .selectFrom('van_load_requisitions')
      .select(['id', 'status'])
      .where('id', '=', requisitionId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!req) throw new AppError('طلب التحميل غير موجود', 'REQUISITION_NOT_FOUND', 404);
    if (req.status !== 'pending') {
      throw new AppError('طلب التحميل تمت معالجته بالفعل', 'ALREADY_PROCESSED', 400);
    }

    await this.db.transaction().execute(async (trx) => {
      const trxAny: any = trx;
      const updated = await trxAny
        .updateTable('van_load_requisitions')
        .set({
          status: 'rejected',
          rejection_reason: rejectionReason || 'تم الرفض بواسطة المشرف',
          reviewed_by: reviewedByUserId,
          reviewed_at: sql`NOW()`,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', requisitionId)
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'pending')
        .returning('id')
        .execute();
      if (updated.length !== 1) {
        throw new AppError('طلب التحميل تمت معالجته بالفعل', 'ALREADY_PROCESSED', 400);
      }
      // Pack 4: allocated pre-sales orders return to 'approved'
      // with their warehouse reservation intact.
      await unallocatePreSalesOrders(trxAny, { tenantId, requisitionId });
    });

    return { ok: true, requisitionId, status: 'rejected' };
  }

  async deleteLoadRequisition(tenantId: string, requisitionId: number) {
    const req = await this.anyDb
      .selectFrom('van_load_requisitions')
      .select(['id', 'status', 'doc_no'])
      .where('id', '=', requisitionId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!req) throw new AppError('طلب التحميل غير موجود', 'REQUISITION_NOT_FOUND', 404);
    if (req.status === 'dispatched') {
      throw new AppError(
        'لا يمكن حذف إذن تحميل تم صرفه وتحميله بالفعل على السيارة، يمكنك تصفية الرحلة من شاشة الرحلات',
        'CANNOT_DELETE_DISPATCHED',
        400,
      );
    }
    // INV-VAN-DISPATCHED-PERMIT-IMMUTABLE: a dispatched permit is never deleted: re-read under lock in
    // one transaction, re-check the status, and delete only a
    // pending/rejected row requiring exactly one affected row.
    // Pre-sales allocations are released only AFTER that conditional
    // delete succeeds, in the same transaction — releasing them
    // first would unallocate a permit that then turns out to have
    // been dispatched and undeletable.
    let docNo = req.doc_no;
    await this.db.transaction().execute(async (trx) => {
      const trxAny: any = trx;
      const locked = await trxAny
        .selectFrom('van_load_requisitions')
        .select(['id', 'status', 'doc_no'])
        .where('id', '=', requisitionId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!locked) throw new AppError('طلب التحميل غير موجود', 'REQUISITION_NOT_FOUND', 404);
      if (locked.status === 'dispatched') {
        throw new AppError(
          'لا يمكن حذف إذن تحميل تم صرفه وتحميله بالفعل على السيارة، يمكنك تصفية الرحلة من شاشة الرحلات',
          'CANNOT_DELETE_DISPATCHED',
          400,
        );
      }
      docNo = locked.doc_no;
      const deleted = await trxAny
        .deleteFrom('van_load_requisitions')
        .where('id', '=', requisitionId)
        .where('tenant_id', '=', tenantId)
        .where('status', 'in', ['pending', 'rejected'])
        .returning('id')
        .execute();
      if (deleted.length !== 1) {
        throw new AppError('لا يمكن حذف طلب تمت معالجته بالفعل', 'ALREADY_PROCESSED', 400);
      }
      await unallocatePreSalesOrders(trxAny, { tenantId, requisitionId });
    });
    return { ok: true, requisitionId, docNo };
  }

  async cancelLoadRequisitionByDriver(tenantId: string, repId: number, requisitionId: number) {
    const req = await this.anyDb
      .selectFrom('van_load_requisitions')
      .selectAll()
      .where('id', '=', requisitionId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();

    if (!req) {
      throw new AppError('طلب التحميل غير موجود', 'REQUISITION_NOT_FOUND', 404);
    }

    if (Number(req.rep_id) !== Number(repId)) {
      throw new AppError('غير مصرح لك بإلغاء هذا الطلب', 'FORBIDDEN', 403);
    }

    if (req.status !== 'pending') {
      if (req.status === 'dispatched') {
        throw new AppError('لا يمكن إلغاء إذن تحميل تم اعتماده وصرفه بالفعل للسيارة', 'ALREADY_DISPATCHED', 400);
      }
      throw new AppError('لا يمكن إلغاء طلب تمت معالجته بالفعل', 'ALREADY_PROCESSED', 400);
    }

    // INV-VAN-DISPATCHED-PERMIT-IMMUTABLE: a dispatched permit is never cancelled by the driver:
    // re-read under lock in one transaction, re-check ownership and
    // status, and delete only the rep's own still-pending row
    // requiring exactly one affected row. Allocations release only
    // after that conditional delete succeeds, same transaction.
    let lockedReq: any = req;
    await this.db.transaction().execute(async (trx) => {
      const trxAny: any = trx;
      const locked = await trxAny
        .selectFrom('van_load_requisitions')
        .selectAll()
        .where('id', '=', requisitionId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!locked) {
        throw new AppError('طلب التحميل غير موجود', 'REQUISITION_NOT_FOUND', 404);
      }
      if (Number(locked.rep_id) !== Number(repId)) {
        throw new AppError('غير مصرح لك بإلغاء هذا الطلب', 'FORBIDDEN', 403);
      }
      if (locked.status !== 'pending') {
        if (locked.status === 'dispatched') {
          throw new AppError('لا يمكن إلغاء إذن تحميل تم اعتماده وصرفه بالفعل للسيارة', 'ALREADY_DISPATCHED', 400);
        }
        throw new AppError('لا يمكن إلغاء طلب تمت معالجته بالفعل', 'ALREADY_PROCESSED', 400);
      }
      lockedReq = locked;
      const deleted = await trxAny
        .deleteFrom('van_load_requisitions')
        .where('id', '=', requisitionId)
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'pending')
        .where('rep_id', '=', repId)
        .returning('id')
        .execute();
      if (deleted.length !== 1) {
        throw new AppError('لا يمكن إلغاء طلب تمت معالجته بالفعل', 'ALREADY_PROCESSED', 400);
      }
      await unallocatePreSalesOrders(trxAny, { tenantId, requisitionId });
    });

    const previousItems =
      typeof lockedReq.requested_items === 'string'
        ? JSON.parse(lockedReq.requested_items)
        : lockedReq.requested_items || [];

    return {
      ok: true,
      requisitionId,
      docNo: lockedReq.doc_no,
      previousItems,
      notes: lockedReq.notes,
      sourceWarehouseId: lockedReq.source_warehouse_id ? Number(lockedReq.source_warehouse_id) : undefined,
    };
  }

  async getDriverWarehouses(tenantId: string, repId?: number) {
    return getDriverWarehouses(this.anyDb, tenantId, repId);
  }

  async getDriverAvailableProducts(tenantId: string, warehouseId?: number, repId?: number) {
    return getDriverAvailableProducts(this.anyDb, tenantId, warehouseId, repId);
  }
}

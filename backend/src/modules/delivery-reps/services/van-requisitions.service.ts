import { Inject, Injectable } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { generateDailySequenceNumber, listRepUsableWarehouseScope, assertWarehouseInRepScope } from './van-common.util';
import {
  computeLocationAvailability,
  computeVanLoadAvailableQty,
  getLocationAvailability,
} from '../../../common/utils/location-stock-ledger';
import {
  groupPendingHoldsByProduct,
  queryReservedHoldsGrouped,
  reservedHoldsFor,
  summarizeProductBalances,
  type ProductBalanceSummary,
  type VanLoadPendingHold,
} from './van-load-availability.helper';
import { evaluateBatchExpiryStatus } from '../rep-target.engine';
import { findLoadRequisitionByClientTxId } from './van-client-tx-idempotency.helper';
import {
  collectPackagingUnits,
  pickDefaultPackagingUnit,
  type PackagingUnit,
} from '../../../common/utils/packaging-units.util';

@Injectable()
export class VanRequisitionsService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  private get anyDb(): any {
    return this.db;
  }

  /**
   * INV-VAN-LOAD-QTY-AVAILABILITY-GATE: the early-fail guard for load
   * quantities. A request for 999,999 cartons against stock 26 used
   * to be saved as a pending permit (submit checked nothing, review
   * stored whatever it was given) and only dispatch refused it. Every
   * line is now checked BEFORE the save, against the same canonical
   * available the dispatch pre-check enforces (on-hand minus
   * reserved, capped by the global leg): qty <= 0 fails with
   * INVALID_LOAD_QTY, qty above the available number fails with
   * INSUFFICIENT_SOURCE_STOCK naming both numbers. The dispatch gate
   * stays the authority under lock — a concurrent move landing after
   * this read still fails closed there — so this check never replaces
   * it, it only stops an impossible permit from being saved.
   */
  private async assertLoadItemsWithinAvailable(
    dbHandle: any,
    tenantId: string,
    accountId: string,
    items: { productId: number; qty: number; sourceWarehouseId?: number }[],
    resolveWarehouseId: (item: { productId: number; qty: number; sourceWarehouseId?: number }) => number,
  ): Promise<void> {
    for (const item of items) {
      const pid = Number(item.productId);
      const qty = Number(item.qty);
      if (!Number.isFinite(qty) || qty <= 0) {
        throw new AppError(`الكمية المطلوبة للصنف #${pid} يجب أن تكون أكبر من صفر`, 'INVALID_LOAD_QTY', 400);
      }
      const warehouseId = resolveWarehouseId(item);
      // Read-only availability on the caller's handle: no balance row
      // is created and no quantity is seeded, so the check itself
      // never mutates stock. An unknown product fails closed here
      // with PRODUCT_NOT_FOUND instead of reaching the save.
      const availability = await getLocationAvailability(dbHandle, {
        tenantId,
        accountId,
        productId: pid,
        locationId: warehouseId,
      });
      const avail = computeVanLoadAvailableQty(availability);
      if (avail < qty) {
        throw new AppError(
          `رصيد المستودع المصدر لا يكفي للصنف #${pid}. المتوفر للتحميل: ${avail}، المطلوب: ${qty}`,
          'INSUFFICIENT_SOURCE_STOCK',
          400,
        );
      }
    }
  }

  async submitLoadRequisition(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: {
      sourceWarehouseId?: number;
      items: { productId: number; qty: number; sourceWarehouseId?: number; sourceWarehouseName?: string }[];
      notes?: string;
      allowMultiplePending?: boolean;
      clientTxId?: string;
    },
  ) {
    if (!payload.items || !payload.items.length) {
      throw new AppError('يجب تحديد صنف واحد على الأقل لطلب التحميل', 'EMPTY_LOAD_ITEMS', 400);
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

    // Single Pending Requisition Invariant: prevent driver from spamming pending requests
    if (!payload.allowMultiplePending) {
      const pendingReq = await this.anyDb
        .selectFrom('van_load_requisitions')
        .select(['id', 'doc_no'])
        .where('tenant_id', '=', tenantId)
        .where('rep_id', '=', repId)
        .where('status', '=', 'pending')
        .orderBy('id', 'desc')
        .executeTakeFirst();

      if (pendingReq) {
        throw new AppError(
          `لديك طلب إذن تحميل معلق بالفعل (#${pendingReq.doc_no}) قيد مراجعة المشرف، يمكنك إلغاؤه وتعديل أصنافه أو انتظار اعتماده وصرفه`,
          'PENDING_REQUISITION_EXISTS',
          400,
        );
      }
    }

    let defaultWhId: number | undefined;
    const defaultWh = await this.anyDb
      .selectFrom('stock_locations')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .where('location_type', '!=', 'van_stock')
      .orderBy('id', 'asc')
      .executeTakeFirst();
    if (defaultWh) defaultWhId = Number(defaultWh.id);

    // INV-VAN-LOAD-QTY-AVAILABILITY-GATE: refuse an impossible qty
    // before any permit row is written — the same canonical
    // available the dispatch pre-check enforces, resolved per line
    // to its own source warehouse (explicit top-level warehouse,
    // per-item warehouse, or the default warehouse).
    await this.assertLoadItemsWithinAvailable(this.anyDb, tenantId, accountId, payload.items, (it) =>
      Number(it.sourceWarehouseId || payload.sourceWarehouseId || defaultWhId || 1),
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
      const whId = item.sourceWarehouseId ? Number(item.sourceWarehouseId) : defaultWhId || 1;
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
      .leftJoin('delivery_representatives as dr', 'dr.id', 'vlr.rep_id')
      .leftJoin('stock_locations as src', 'src.id', 'vlr.source_warehouse_id')
      .leftJoin('users as u', 'u.id', 'vlr.reviewed_by')
      .select([
        'vlr.id',
        'vlr.doc_no as docNo',
        'vlr.rep_id as repId',
        sql<string>`coalesce(dr.name, '')`.as('repName'),
        sql<string>`coalesce(
          dr.vehicle_plate,
          (SELECT fv.plate_number 
           FROM fleet_vehicle_drivers fvd 
           JOIN fleet_vehicles fv ON fv.id = fvd.vehicle_id 
           WHERE fvd.rep_id = vlr.rep_id AND fvd.tenant_id = vlr.tenant_id AND fvd.is_active = true 
           ORDER BY fvd.id DESC LIMIT 1),
          (SELECT fv2.plate_number 
           FROM fleet_vehicles fv2 
           WHERE fv2.assigned_rep_id = vlr.rep_id AND fv2.tenant_id = vlr.tenant_id 
           ORDER BY fv2.id DESC LIMIT 1),
          ''
        )`.as('vehiclePlate'),
        'vlr.source_warehouse_id as sourceWarehouseId',
        sql<string>`coalesce(src.name, '')`.as('sourceWarehouseName'),
        'vlr.status',
        'vlr.requested_items as requestedItems',
        'vlr.approved_items as approvedItems',
        'vlr.notes',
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
    const parsedRows = rows.map((r: any) => {
      const req = typeof r.requestedItems === 'string' ? JSON.parse(r.requestedItems) : r.requestedItems || [];
      const app = typeof r.approvedItems === 'string' ? JSON.parse(r.approvedItems) : r.approvedItems || req;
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
        // pre-check — on-hand minus reserved, capped by the global
        // leg — never the raw on-hand qty. The balance rows are read
        // for every location (not just the source) so the unassigned
        // leg and the global-vs-located discrepancy match the
        // ledger's read-only availability exactly.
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
          const packUnit = it.packagingUnit || uInfo?.packagingUnit;
          const baseName = it.unitName || uInfo?.baseUnitName || 'قطعة';
          const isWeight =
            it.isWeight !== undefined
              ? Boolean(it.isWeight)
              : Boolean(uInfo?.isWeight || /كجم|كيلو|جرام|جم|وزن|kg/i.test(p?.name || ''));

          // Canonical available at the source warehouse (same function
          // the form and the dispatch pre-check read).
          const bal = balanceByProduct.get(pid);
          const whBal = bal?.byWarehouse.get(Number(r.sourceWarehouseId));
          const globalStock = Number(p?.stockQty || 0);
          const globalReserved = Number(p?.reservedQty || 0);
          const discrepancy = globalStock - (bal?.locatedSum || 0);
          const unassignedQty = (bal?.unassignedQty || 0) + (discrepancy > 0.001 ? discrepancy : 0);
          const warehouseAvailQty = computeVanLoadAvailableQty(
            computeLocationAvailability({
              locationQty: whBal?.qty || 0,
              locationReserved: whBal?.reservedQty || 0,
              unassignedQty,
              unassignedReserved: bal?.unassignedReserved || 0,
              globalStock,
              globalReserved,
            }),
          );

          let cartons = it.cartons !== undefined ? Number(it.cartons) : undefined;
          let pieces = it.pieces !== undefined ? Number(it.pieces) : undefined;
          const qty = Number(it.qty || 0);

          if (cartons === undefined && packUnit && packUnit.multiplier > 1) {
            cartons = Math.floor(qty / packUnit.multiplier);
            pieces = qty % packUnit.multiplier;
          }

          let packingText = it.packingText;
          if (!packingText) {
            if (packUnit && (cartons !== undefined || pieces !== undefined)) {
              const c = cartons || 0;
              const pCount = pieces || 0;
              if (c > 0 && pCount > 0) {
                packingText = `${c} ${packUnit.name} + ${pCount} ${baseName}`;
              } else if (c > 0) {
                packingText = `${c} ${packUnit.name}`;
              } else {
                packingText = `${pCount} ${baseName}`;
              }
            } else if (isWeight) {
              packingText = `${qty} ${baseName}`;
            } else {
              packingText = `${qty} ${baseName}`;
            }
          }

          return {
            ...it,
            productName: p?.name || `صنف #${pid}`,
            barcode: p?.barcode || '',
            retailPrice: Number(p?.retailPrice || 0),
            warehouseAvailQty,
            onHandQty: (whBal?.qty || 0) + unassignedQty,
            reservedQty: (whBal?.reservedQty || 0) + (bal?.unassignedReserved || 0),
            reservedHolds: reservedHoldsFor(reservedHoldsByProduct, pid, Number(r.sourceWarehouseId)),
            unitName: baseName,
            packagingUnit: packUnit,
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

    return parsedRows;
  }

  async reviewLoadRequisition(
    tenantId: string,
    requisitionId: number,
    approvedItems: { productId: number; qty: number }[],
    notes?: string,
    sourceWarehouseId?: number,
  ) {
    const req = await this.anyDb
      .selectFrom('van_load_requisitions')
      .select(['id', 'status', 'account_id', 'source_warehouse_id'])
      .where('id', '=', requisitionId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!req) throw new AppError('طلب التحميل غير موجود', 'REQUISITION_NOT_FOUND', 404);
    if (req.status !== 'pending') {
      throw new AppError('لا يمكن تعديل طلب تمت معالجته بالفعل', 'ALREADY_PROCESSED', 400);
    }

    // INV-VAN-LOAD-QTY-AVAILABILITY-GATE: the supervisor cannot
    // approve more than the source warehouse can load — the check
    // reads the row's own account and the (possibly new) source
    // warehouse, so a warehouse switch is validated against the new
    // warehouse, not the old one.
    await this.assertLoadItemsWithinAvailable(this.anyDb, tenantId, req.account_id, approvedItems, () =>
      Number(sourceWarehouseId || req.source_warehouse_id),
    );

    const updateSet: any = {
      approved_items: JSON.stringify(approvedItems),
      notes: notes || undefined,
      updated_at: sql`NOW()`,
    };
    if (sourceWarehouseId && Number(sourceWarehouseId) > 0) {
      updateSet.source_warehouse_id = Number(sourceWarehouseId);
    }

    await this.anyDb
      .updateTable('van_load_requisitions')
      .set(updateSet)
      .where('id', '=', requisitionId)
      .where('tenant_id', '=', tenantId)
      .execute();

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

    await this.anyDb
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
      .execute();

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
    await this.anyDb
      .deleteFrom('van_load_requisitions')
      .where('id', '=', requisitionId)
      .where('tenant_id', '=', tenantId)
      .execute();
    return { ok: true, requisitionId, docNo: req.doc_no };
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

    const previousItems =
      typeof req.requested_items === 'string' ? JSON.parse(req.requested_items) : req.requested_items || [];

    await this.anyDb
      .deleteFrom('van_load_requisitions')
      .where('id', '=', requisitionId)
      .where('tenant_id', '=', tenantId)
      .execute();

    return {
      ok: true,
      requisitionId,
      docNo: req.doc_no,
      previousItems,
      notes: req.notes,
      sourceWarehouseId: req.source_warehouse_id ? Number(req.source_warehouse_id) : undefined,
    };
  }

  async getDriverWarehouses(tenantId: string, repId?: number) {
    // INV-REP-SCOPED-DRIVER-READS (M19/D10): a driver call carries
    // repId and sees only the operational warehouses he has loaded
    // from (his trips' / requisitions' source warehouses). A rep with
    // no load history yet falls back to the full list — see
    // listRepUsableWarehouseScope — because no assignment source
    // exists to restrict him to. Staff calls (no repId) are unchanged.
    let rows: any[];
    if (repId != null) {
      const scope = await listRepUsableWarehouseScope(this.anyDb, tenantId, repId);
      if (scope.hasLoadHistory) {
        rows = await this.anyDb
          .selectFrom('stock_locations')
          .select(['id', 'name', 'code', 'location_type'])
          .where('tenant_id', '=', tenantId)
          .where('is_active', '=', true)
          .where('location_type', '!=', 'van_stock')
          .where('id', 'in', [...scope.sourceWarehouseIds])
          .orderBy('id', 'asc')
          .execute();
        return rows.map((r: any) => ({
          id: Number(r.id),
          name: r.name,
          code: r.code || '',
          locationType: r.location_type,
        }));
      }
    }
    rows = await this.anyDb
      .selectFrom('stock_locations')
      .select(['id', 'name', 'code', 'location_type'])
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .where('location_type', '!=', 'van_stock')
      .orderBy('id', 'asc')
      .execute();

    return rows.map((r: any) => ({
      id: Number(r.id),
      name: r.name,
      code: r.code || '',
      locationType: r.location_type,
    }));
  }

  async getDriverAvailableProducts(tenantId: string, warehouseId?: number, repId?: number) {
    // INV-REP-SCOPED-DRIVER-READS (M19/D10): a driver call carries
    // repId and sees stock only in his own usable warehouses (same
    // evidence scope as getDriverWarehouses); an explicitly requested
    // warehouse outside that scope is refused with a specific 403.
    // The per-warehouse breakdown (warehouseStocks) is restricted the
    // same way — previously it listed every warehouse even when a
    // single warehouse was requested. Staff calls (no repId) keep the
    // full-tenant behaviour.
    let repScope: Awaited<ReturnType<typeof listRepUsableWarehouseScope>> | null = null;
    if (repId != null) {
      repScope = await listRepUsableWarehouseScope(this.anyDb, tenantId, repId);
      if (warehouseId && Number(warehouseId) > 0) {
        assertWarehouseInRepScope(repScope, Number(warehouseId));
      }
    }

    const products = await this.anyDb
      .selectFrom('products as p')
      .leftJoin('suppliers as s', 's.id', 'p.supplier_id')
      .leftJoin('product_categories as pc', 'pc.id', 'p.category_id')
      .select([
        'p.id',
        'p.name',
        'p.barcode',
        'p.retail_price',
        'p.stock_qty',
        'p.reserved_qty',
        'p.is_active',
        'p.supplier_id',
        's.name as supplier_name',
        'p.category_id',
        'pc.name as category_name',
        'p.metadata',
      ])
      .where('p.tenant_id', '=', tenantId)
      .where('p.is_active', '=', true)
      .orderBy('p.name', 'asc')
      .execute();

    let stockQuery = this.anyDb
      .selectFrom('product_location_stock as pls')
      .innerJoin('stock_locations as sl', 'sl.id', 'pls.location_id')
      .select([
        'pls.product_id',
        'pls.location_id',
        'sl.name as location_name',
        sql<number>`cast(coalesce(pls.qty, 0) as numeric)`.as('qty'),
        sql<number>`cast(coalesce(pls.reserved_qty, 0) as numeric)`.as('reservedQty'),
      ])
      .where('pls.tenant_id', '=', tenantId)
      .where('sl.is_active', '=', true)
      .where('sl.location_type', '!=', 'van_stock');

    // INV-REP-SCOPED-DRIVER-READS (M19/D10): stock rows only from the
    // rep's own usable warehouses (bootstrap: no history yet means no
    // restriction — see listRepUsableWarehouseScope).
    if (repScope?.hasLoadHistory) {
      stockQuery = stockQuery.where('sl.id', 'in', [...repScope.sourceWarehouseIds]);
    }

    const stockRows = await stockQuery.execute();

    const stockMap = new Map<
      number,
      Array<{ warehouseId: number; warehouseName: string; qty: number; reservedQty: number }>
    >();
    for (const row of stockRows) {
      const pid = Number(row.product_id);
      const qty = Number(row.qty || 0);
      const reservedQty = Number(row.reservedQty || 0);
      // A warehouse with zero on-hand but a reservation still counts:
      // it is the warehouse the gate would refuse a load from.
      if (qty > 0 || reservedQty > 0) {
        const list = stockMap.get(pid) || [];
        list.push({
          warehouseId: Number(row.location_id),
          warehouseName: row.location_name,
          qty,
          reservedQty,
        });
        stockMap.set(pid, list);
      }
    }

    const productIds = products.map((p: any) => Number(p.id));
    const unitsMap = new Map<
      number,
      {
        baseUnitName: string;
        packagingUnit?: { name: string; multiplier: number };
        packagingUnits: PackagingUnit[];
        isWeight: boolean;
      }
    >();
    const fefoBatchMap = new Map<number, { batchNumber: string | null; expiryDate: string }>();
    // INV-VAN-LOAD-AVAILABLE-QTY (F10): per-product balance detail for
    // the canonical available (all locations, so the unassigned leg
    // and the global-vs-located discrepancy match the ledger), and the
    // pending load permits that will draw from the same stock.
    const balanceByProduct = new Map<number, ProductBalanceSummary>();
    const holdsByProduct = new Map<number, VanLoadPendingHold[]>();
    let reservedHoldsByProduct: Map<number, any> = new Map();

    if (productIds.length > 0) {
      const [unitRows, batchRows, genericBatchRows, balanceRows, pendingReqRows] = await Promise.all([
        this.anyDb
          .selectFrom('product_units')
          .select(['product_id', 'name', 'multiplier', 'is_base_unit', 'is_sale_unit_default'])
          .where('tenant_id', '=', tenantId)
          .where('product_id', 'in', productIds)
          .orderBy('multiplier', 'desc')
          .execute(),
        this.anyDb
          .selectFrom('pharmacy_batches')
          .select(['product_id', 'batch_number', 'expiry_date', 'quantity', 'location_id'])
          .where('tenant_id', '=', tenantId)
          .where('product_id', 'in', productIds)
          .where(sql<boolean>`cast(coalesce(quantity, 0) as numeric) > 0`)
          .orderBy('expiry_date', 'asc')
          .execute()
          .catch(() => []),
        // INV-VAN-GENERIC-FEFO: the generic ledger feeds the same
        // display. NULL expiry sorts LAST (dated rows win the slot);
        // a NULL-expiry row claims it only when no dated row exists.
        this.anyDb
          .selectFrom('inventory_batches')
          .select(['product_id', 'batch_number', 'expiry_date', 'quantity', 'location_id'])
          .where('tenant_id', '=', tenantId)
          .where('product_id', 'in', productIds)
          .where(sql<boolean>`cast(coalesce(quantity, 0) as numeric) > 0`)
          .orderBy('expiry_date', (ob: any) => ob.asc().nullsLast())
          .orderBy('id', 'asc')
          .execute()
          .catch(() => []),
        this.anyDb
          .selectFrom('product_location_stock')
          .select(['product_id', 'location_id', 'branch_id', 'qty', 'reserved_qty'])
          .where('tenant_id', '=', tenantId)
          .where('product_id', 'in', productIds)
          .execute()
          .catch(() => []),
        this.anyDb
          .selectFrom('van_load_requisitions as vlr')
          .leftJoin('delivery_representatives as dr', 'dr.id', 'vlr.rep_id')
          .select([
            'vlr.doc_no as docNo',
            'vlr.rep_id as repId',
            sql<string>`coalesce(dr.name, '')`.as('repName'),
            'vlr.source_warehouse_id as sourceWarehouseId',
            'vlr.requested_items as requestedItems',
            'vlr.approved_items as approvedItems',
          ])
          .where('vlr.tenant_id', '=', tenantId)
          .where('vlr.status', '=', 'pending')
          .orderBy('vlr.id', 'asc')
          .execute()
          .catch(() => []),
      ]);

      for (const b of batchRows || []) {
        const pid = Number(b.product_id);
        if (!pid || !b.expiry_date) continue;
        if (warehouseId && b.location_id && Number(b.location_id) !== Number(warehouseId)) continue;
        if (repScope?.hasLoadHistory && b.location_id && !repScope.sourceWarehouseIds.has(Number(b.location_id)))
          continue;
        if (!fefoBatchMap.has(pid)) {
          fefoBatchMap.set(pid, {
            batchNumber: b.batch_number ? String(b.batch_number) : null,
            expiryDate: String(b.expiry_date),
          });
        }
      }

      // Generic rows fill only products the pharmacy query did not claim:
      // the pharmacy ledger wins the display, same as the deduct.
      for (const b of genericBatchRows || []) {
        const pid = Number(b.product_id);
        if (!pid || fefoBatchMap.has(pid)) continue;
        if (warehouseId && b.location_id && Number(b.location_id) !== Number(warehouseId)) continue;
        if (repScope?.hasLoadHistory && b.location_id && !repScope.sourceWarehouseIds.has(Number(b.location_id)))
          continue;
        fefoBatchMap.set(pid, {
          batchNumber: b.batch_number ? String(b.batch_number) : null,
          expiryDate: b.expiry_date ? String(b.expiry_date) : '',
        });
      }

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

      for (const [pid, entry] of summarizeProductBalances(balanceRows || [])) {
        balanceByProduct.set(pid, entry);
      }

      for (const [pid, holds] of groupPendingHoldsByProduct(pendingReqRows || [])) {
        holdsByProduct.set(pid, holds);
      }
    }

    reservedHoldsByProduct = await queryReservedHoldsGrouped(this.anyDb, tenantId, productIds);

    const targetWhId = warehouseId && Number(warehouseId) > 0 ? Number(warehouseId) : undefined;
    const nowRef = new Date();

    return products.map((p: any) => {
      const pId = Number(p.id);
      // INV-REP-SCOPED-DRIVER-READS (M19/D10): the breakdown lists only
      // the requested warehouse when one was requested — previously it
      // listed every warehouse's stock even for a single-warehouse
      // request. (The rep scope above already filtered stockMap.)
      const allWhStocks = stockMap.get(pId) || [];
      // INV-VAN-LOAD-AVAILABLE-QTY (F10): the form shows the SAME
      // canonical available the dispatch pre-check and the stock gate
      // enforce — on-hand minus reserved, capped by the global leg —
      // never the raw on-hand qty. totalStock keeps its on-hand
      // meaning so the two numbers stay distinguishable (problem 32).
      const bal = balanceByProduct.get(pId);
      const globalStock = Number(p.stock_qty || 0);
      const globalReserved = Number(p.reserved_qty || 0);
      const discrepancy = globalStock - (bal?.locatedSum || 0);
      const unassignedQty = (bal?.unassignedQty || 0) + (discrepancy > 0.001 ? discrepancy : 0);
      const unassignedReserved = bal?.unassignedReserved || 0;
      const canonicalFor = (locationQty: number, locationReserved: number): number =>
        computeVanLoadAvailableQty(
          computeLocationAvailability({
            locationQty,
            locationReserved,
            unassignedQty,
            unassignedReserved,
            globalStock,
            globalReserved,
          }),
        );
      const whStocks = (targetWhId ? allWhStocks.filter((w) => w.warehouseId === targetWhId) : allWhStocks).map(
        (w) => ({ ...w, availableQty: canonicalFor(w.qty, w.reservedQty) }),
      );
      const totalStock = targetWhId ? whStocks[0]?.qty || 0 : whStocks.reduce((sum, w) => sum + w.qty, 0);
      // One requested warehouse: the canonical number for that
      // warehouse — computed from the warehouse row even when the row
      // is missing, because unassigned stock is sellable from any
      // warehouse and the gate would drain it in. No filter: the
      // per-warehouse location legs (each floored at zero) plus the
      // single unassigned leg, capped by the global leg — the same
      // three legs, aggregated.
      const targetRow = targetWhId ? allWhStocks.find((w) => w.warehouseId === targetWhId) : undefined;
      const availableQty = targetWhId
        ? canonicalFor(targetRow?.qty || 0, targetRow?.reservedQty || 0)
        : Math.min(
            whStocks.reduce((sum, w) => sum + Math.max(0, w.qty - w.reservedQty), 0) +
              Math.max(0, unassignedQty - unassignedReserved),
            Math.max(0, globalStock - globalReserved),
          );
      const reservedQty = targetWhId
        ? targetRow?.reservedQty || 0
        : whStocks.reduce((sum, w) => sum + w.reservedQty, 0) + unassignedReserved;
      const pendingHolds = (holdsByProduct.get(pId) || []).filter(
        (h) => targetWhId === undefined || h.sourceWarehouseId === targetWhId,
      );
      const unitInfo = unitsMap.get(pId);
      const baseUnit = unitInfo?.baseUnitName || 'قطعة';
      const isWeight = Boolean(unitInfo?.isWeight || /كجم|كيلو|جرام|جم|وزن|kg/i.test(p.name || ''));

      let metaObj: any = null;
      if (p.metadata) {
        if (typeof p.metadata === 'string') {
          try {
            metaObj = JSON.parse(p.metadata);
          } catch {
            metaObj = null;
          }
        } else if (typeof p.metadata === 'object') {
          metaObj = p.metadata;
        }
      }

      const fefoBatch = fefoBatchMap.get(pId);
      const rawExpiry = fefoBatch?.expiryDate || metaObj?.expiry_date || metaObj?.expiryDate || null;
      const rawBatchNo = fefoBatch?.batchNumber || metaObj?.batch_number || metaObj?.batchNumber || null;
      const expiryInfo = evaluateBatchExpiryStatus(rawExpiry, nowRef, 60);

      return {
        id: pId,
        name: p.name,
        barcode: p.barcode || '',
        sku: p.barcode || '',
        retailPrice: Number(p.retail_price || 0),
        unit: baseUnit,
        packagingUnit: unitInfo?.packagingUnit,
        packagingUnits: unitInfo?.packagingUnits || [],
        isWeight,
        totalStock,
        onHandQty: totalStock,
        availableQty,
        reservedQty,
        pendingHolds,
        reservedHolds: reservedHoldsFor(reservedHoldsByProduct, pId, targetWhId),
        warehouseStocks: whStocks,
        supplierId: p.supplier_id ? Number(p.supplier_id) : undefined,
        supplierName: (p.supplier_name || '').trim() || 'الشركة العامة',
        categoryId: p.category_id ? Number(p.category_id) : undefined,
        categoryName: (p.category_name || '').trim() || undefined,
        earliestExpiryDate: expiryInfo.earliestExpiryDate,
        batchNumber: rawBatchNo ? String(rawBatchNo) : null,
        expiryStatus: expiryInfo.status,
        daysToExpiry: expiryInfo.daysRemaining,
      };
    });
  }
}

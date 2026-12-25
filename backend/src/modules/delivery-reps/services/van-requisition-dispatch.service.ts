/*
 * Requisition dispatch (van-sales split-9 out of VanSalesService).
 * Pure move: createLoadRequisitionByAdmin + approveAndDispatchRequisition,
 * unchanged, behind the VanSalesService delegating facade. The two are
 * coupled (the first calls the second), so they move together. The
 * facade owns the injected services; this service receives them bound
 * via VanRequisitionDispatchDeps, so the moved bodies are byte-identical
 * to the originals except for ONE documented deviation:
 * createLoadRequisitionByAdmin calls the injected dispatchRequisition
 * dep (bound to the facade's approveAndDispatchRequisition delegate)
 * instead of the sibling method directly, because the
 * driver-requisition-dto-whitelist spec case (d) monkey-patches
 * approveAndDispatchRequisition on the facade instance after
 * construction — routing through the dep preserves that mock (the S2
 * rapid-fire precedent, adapted to a moved method; S7's deviation,
 * reused). The accessor in the facade is LAZY-ONLY by design (S2
 * pattern) for the same reason.
 */
import { Injectable } from '@nestjs/common';
import { Kysely } from '../../../database/kysely';
import { AppError } from '../../../common/errors/app-error';
import { Database } from '../../../database/database.types';
import { VanRequisitionsService } from './van-requisitions.service';
import { VanTripLifecycleService } from './van-trip-lifecycle.service';
import {
  consumeAllocatedPreSalesReservation,
  markAllocatedPreSalesOrdersLoaded,
} from './van-pre-sales/pre-sales-load-dispatch';

export type VanRequisitionDispatchDeps = {
  db: Kysely<Database>;
  vanRequisitionsService: VanRequisitionsService;
  submitLoadRequisition: VanRequisitionsService['submitLoadRequisition'];
  dispatchRequisition: (
    tenantId: string,
    accountId: string,
    requisitionId: number,
    reviewedByUserId: number,
  ) => Promise<{ ok: boolean; requisitionId: number; tripId: number; docNo: string; isSupplementary: boolean }>;
  loadSupplementaryStockToActiveTrip: VanTripLifecycleService['loadSupplementaryStockToActiveTrip'];
  openTripAndLoad: VanTripLifecycleService['openTripAndLoad'];
};

@Injectable()
export class VanRequisitionDispatchService {
  private readonly db: Kysely<Database>;
  private readonly vanRequisitionsService: VanRequisitionsService;
  private readonly submitLoadRequisition: VanRequisitionDispatchDeps['submitLoadRequisition'];
  private readonly dispatchRequisition: VanRequisitionDispatchDeps['dispatchRequisition'];
  private readonly loadSupplementaryStockToActiveTrip: VanRequisitionDispatchDeps['loadSupplementaryStockToActiveTrip'];
  private readonly openTripAndLoad: VanRequisitionDispatchDeps['openTripAndLoad'];

  constructor(deps: VanRequisitionDispatchDeps) {
    this.db = deps.db;
    this.vanRequisitionsService = deps.vanRequisitionsService;
    this.submitLoadRequisition = deps.submitLoadRequisition;
    this.dispatchRequisition = deps.dispatchRequisition;
    this.loadSupplementaryStockToActiveTrip = deps.loadSupplementaryStockToActiveTrip;
    this.openTripAndLoad = deps.openTripAndLoad;
  }

  private get anyDb(): any {
    return this.db;
  }

  // =========================================================================
  // LOAD REQUISITIONS — DISPATCH (admin funnel + dispatch)
  // =========================================================================

  async createLoadRequisitionByAdmin(
    tenantId: string,
    accountId: string,
    userId: number,
    payload: {
      repId: number;
      customerId?: number;
      sourceWarehouseId?: number;
      items: { productId: number; qty: number; sourceWarehouseId?: number; sourceWarehouseName?: string }[];
      notes?: string;
      dispatchImmediately?: boolean;
    },
  ) {
    const repId = Number(payload.repId);
    if (!repId) {
      throw new AppError('يرجى تحديد مندوب التوزيع أولاً', 'REP_REQUIRED', 400);
    }
    const subRes = await this.submitLoadRequisition(repId, tenantId, accountId, {
      sourceWarehouseId: payload.sourceWarehouseId,
      items: payload.items,
      notes: payload.notes,
      customerId: payload.customerId,
      allowMultiplePending: Boolean(payload.dispatchImmediately),
      executingUserId: userId,
    });

    if (payload.dispatchImmediately) {
      try {
        const dispatchRes = await this.dispatchRequisition(tenantId, accountId, subRes.requisitionId, userId);
        return {
          ok: true,
          docNo: subRes.docNo,
          requisitionId: subRes.requisitionId,
          dispatched: true,
          tripId: dispatchRes.tripId,
          isSupplementary: dispatchRes.isSupplementary,
        };
      } catch (err) {
        // INV-VAN-LOAD-QTY-AVAILABILITY-GATE: this permit was created
        // only to be dispatched at once, and the dispatch runs in its
        // own transaction — so a failed dispatch leaves a pending
        // permit that can never dispatch. Remove the just-created
        // pending rows (a multi-warehouse submit creates one per
        // warehouse; the explicit-warehouse branch returns only the
        // first id) and rethrow the original dispatch error. A delete
        // that itself fails leaves the permit pending — the
        // pre-existing behaviour, never worse — so it is swallowed.
        const createdIdsList = (subRes as { requisitionIds?: number[] }).requisitionIds;
        const createdIds = createdIdsList && createdIdsList.length > 0 ? createdIdsList : [subRes.requisitionId];
        for (const id of createdIds) {
          try {
            await this.vanRequisitionsService.deleteLoadRequisition(tenantId, id);
          } catch {
            // The permit stays pending; the dispatch error below is
            // what the caller must see.
          }
        }
        throw err;
      }
    }

    return {
      ok: true,
      docNo: subRes.docNo,
      requisitionId: subRes.requisitionId,
      dispatched: false,
    };
  }

  async approveAndDispatchRequisition(
    tenantId: string,
    accountId: string,
    requisitionId: number,
    reviewedByUserId: number,
  ) {
    // Atomic single-transaction dispatch: lock the requisition FOR UPDATE first,
    // check status === 'pending', run the trip open / supplementary load on the
    // SAME transaction handle, and flip status -> 'dispatched' before commit.
    // Concurrent double-clicks block on the row lock and fail closed cleanly,
    // and any failure rolls back both stock movement and status together.
    return await this.db.transaction().execute(async (trx) => {
      const trxAny = trx as unknown as Kysely<Record<string, Record<string, unknown>>>;
      const req = await this.vanRequisitionsService.getRequisitionForDispatch(tenantId, requisitionId, trxAny);

      // Pack 4: consolidation kept the pre-sales warehouse
      // reservation, so consume it inside this dispatch transaction
      // before the load availability check reads on-hand minus
      // reserved. A failed load rolls the consumption back too.
      await consumeAllocatedPreSalesReservation(trx, {
        tenantId,
        accountId,
        requisitionId,
        itemsToLoad: req.itemsToLoad,
        sourceWarehouseId: Number(req.source_warehouse_id),
      });

      // Check if the rep already has an active open trip (locked under this same trx)
      const existingTrip = await trxAny
        .selectFrom('van_sales_trips as vt')
        .select(['vt.id'])
        .where('vt.rep_id', '=', Number(req.rep_id))
        .where('vt.tenant_id', '=', tenantId)
        .where('vt.status', '=', 'open')
        .orderBy('vt.id', 'desc')
        .forUpdate()
        .executeTakeFirst();

      let tripId: number;
      let isSupplementary = false;

      if (existingTrip) {
        // Driver already has an open trip -> Supplementary load into active trip!
        const loadResult = await this.loadSupplementaryStockToActiveTrip(
          Number(req.rep_id),
          tenantId,
          accountId,
          Number(existingTrip.id),
          {
            sourceWarehouseId: Number(req.source_warehouse_id),
            items: req.itemsToLoad,
            notes: req.notes || `صرف وتحميل إضافي (استعواض) بناءً على طلب إذن تحميل #${req.doc_no}`,
            externalTrx: trx,
            // Package 3 slice C: the reload journal + movements key
            // on this requisition.
            requisitionId,
            executingUserId: reviewedByUserId,
          },
        );
        tripId = loadResult.tripId;
        isSupplementary = true;
      } else {
        // Open a fresh trip for the rep
        const tripResult = await this.openTripAndLoad(Number(req.rep_id), tenantId, accountId, {
          sourceWarehouseId: Number(req.source_warehouse_id),
          items: req.itemsToLoad,
          notes: req.notes || `صرف وتحميل بناءً على طلب إذن تحميل #${req.doc_no}`,
          externalTrx: trx,
          // Package 3 slice C: movements reference the driving
          // permit (see the supplementary branch above).
          requisitionId,
          executingUserId: reviewedByUserId,
        });
        tripId = tripResult.tripId;
      }

      await this.vanRequisitionsService.markRequisitionDispatched(
        tenantId,
        requisitionId,
        tripId,
        reviewedByUserId,
        trxAny,
      );

      // Pack 4: the allocated pre-sales orders are now physically
      // on the van — allocated_for_load -> loaded, same transaction.
      await markAllocatedPreSalesOrdersLoaded(trx, { tenantId, requisitionId });

      return { ok: true, requisitionId, tripId, docNo: req.doc_no, isSupplementary };
    });
  }
}

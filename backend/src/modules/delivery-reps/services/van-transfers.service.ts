import { Inject, Injectable, Optional } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import {
  currencyMoneyDigits,
  roundMoney,
  tenantBaseCurrency,
  AccountingPostingService,
  AccountingTenantFoundationService,
} from '../../accounting/accounting-door';
import {
  moveVanStock,
  sortItemsByProductId,
  generateDailySequenceNumber,
  getOrCreateVanLocation,
  resolveRepLinkedUserId,
} from './van-common.util';
import { moveVanInventoryBatches, moveVanPharmacyBatchesHelper } from './van-inventory-batches.helper';
import { findByClientTxId, requireClientTxId } from '../../../common/utils/client-tx-idempotency.helper';
import { AuditService, AUDIT_EVENT_CODES } from '../../../core/audit/audit.service';

@Injectable()
export class VanTransfersService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    // M18 (INV-REP-VAN-MONEY-AUDIT-ATTRIBUTION): optional so direct
    // `new` callers keep working; VanSalesService passes its
    // AuditService, and Nest resolves it from the imported
    // AuditModule.
    @Optional() private readonly audit?: AuditService,
    // Package 3 slice C: optional for the same reason — the
    // VanSalesService facade constructs this service with (db,
    // audit) only, so an absent injection falls back to a locally
    // built canonical writer (the import-sales precedent) instead
    // of silently skipping the inter-van journal.
    @Optional() private readonly injectedAccountingPosting?: AccountingPostingService,
  ) {}

  private accountingPostingInstance?: AccountingPostingService;
  private get accountingPosting(): AccountingPostingService {
    return (this.accountingPostingInstance ??=
      this.injectedAccountingPosting ?? new AccountingPostingService(new AccountingTenantFoundationService()));
  }

  private get anyDb(): Kysely<Record<string, Record<string, unknown>>> {
    return this.db as unknown as Kysely<Record<string, Record<string, unknown>>>;
  }

  /**
   * Package 3 slice C: locks both sides' trips FOR UPDATE and
   * refuses the transfer when either trip is settled (or submitted
   * for settlement — its stock/cash are already declared). The
   * stored trip id wins; a side with no stored id falls back to
   * that rep's open trip. A side with no trip at all is allowed
   * (stock sitting in the van between trips) and simply gets no
   * loaded_amount adjustment. Locks are taken in ascending trip-id
   * order when both ids are known, so opposite-direction transfers
   * cannot deadlock on the pair.
   */
  private async lockTransferTrips(
    trxAny: any,
    tenantId: string,
    sides: {
      fromRepId: number;
      fromTripId?: number | null;
      toRepId: number;
      toTripId?: number | null;
    },
  ): Promise<{ fromTrip: any | null; toTrip: any | null }> {
    const resolveSide = async (repId: number, tripId: number | null | undefined, sideLabel: string) => {
      let trip: any = null;
      if (tripId) {
        trip = await trxAny
          .selectFrom('van_sales_trips')
          .selectAll()
          .where('id', '=', Number(tripId))
          .where('rep_id', '=', Number(repId))
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();
        if (!trip) {
          throw new AppError(
            `رحلة ${sideLabel} #${Number(tripId)} غير موجودة لهذا المندوب في هذه المنشأة`,
            'TRIP_NOT_FOUND',
            404,
          );
        }
      } else {
        trip = await trxAny
          .selectFrom('van_sales_trips')
          .selectAll()
          .where('rep_id', '=', Number(repId))
          .where('tenant_id', '=', tenantId)
          .where('status', '=', 'open')
          .orderBy('id', 'desc')
          .forUpdate()
          .executeTakeFirst();
      }
      if (
        trip &&
        (trip.status !== 'open' ||
          trip.settlement_status === 'settled' ||
          trip.settlement_status === 'submitted_by_rep')
      ) {
        throw new AppError(
          `لا يمكن التحويل بين السيارتين لأن رحلة ${sideLabel} #${Number(trip.id)} ${trip.settlement_status === 'submitted_by_rep' ? 'مقدّمة للتصفية' : 'تمت تصفيتها أو إغلاقها'}.`,
          'VAN_TRIP_SETTLED_TRANSFER_LOCKED',
          409,
        );
      }
      return trip || null;
    };

    const fromId = sides.fromTripId ? Number(sides.fromTripId) : null;
    const toId = sides.toTripId ? Number(sides.toTripId) : null;
    if (fromId && toId && toId < fromId) {
      const toTrip = await resolveSide(sides.toRepId, toId, 'المندوب المستلم');
      const fromTrip = await resolveSide(sides.fromRepId, fromId, 'المندوب المحوِّل');
      return { fromTrip, toTrip };
    }
    const fromTrip = await resolveSide(sides.fromRepId, fromId, 'المندوب المحوِّل');
    const toTrip = await resolveSide(sides.toRepId, toId, 'المندوب المستلم');
    return { fromTrip, toTrip };
  }

  async createInterVanTransfer(
    tenantId: string,
    accountId: string,
    fromRepId: number,
    payload: {
      toRepId: number;
      fromTripId?: number;
      toTripId?: number;
      items: { productId: number; qty: number }[];
      notes?: string;
      clientTxId: string;
    },
  ) {
    const clientTxId = requireClientTxId(payload, 'التحويل بين السيارتين');
    const replay = await findByClientTxId(this.anyDb, 'van_stock_transfers', tenantId, clientTxId);
    if (replay)
      return { ok: true, transferId: Number(replay.id), transferNo: replay.transfer_no, status: replay.status };
    if (!payload.toRepId || payload.toRepId === fromRepId) {
      throw new AppError('يرجى اختيار مندوب مستلم مختلف عن المندوب المحوّل', 'INVALID_TARGET_REP', 400);
    }
    if (!payload.items || !payload.items.length) {
      throw new AppError('يرجى إضافة صنف واحد على الأقل للتحويل', 'EMPTY_ITEMS', 400);
    }

    const fromRep = await this.anyDb
      .selectFrom('delivery_representatives')
      .selectAll()
      .where('id', '=', fromRepId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    const toRep = await this.anyDb
      .selectFrom('delivery_representatives')
      .selectAll()
      .where('id', '=', payload.toRepId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();

    if (!fromRep) throw new AppError('المندوب المحوّل غير موجود', 'FROM_REP_NOT_FOUND', 404);
    if (!toRep) throw new AppError('المندوب المستلم غير موجود', 'TO_REP_NOT_FOUND', 404);

    const fromVanLoc = await getOrCreateVanLocation(this.db, fromRepId, tenantId, accountId);
    const toVanLoc = await getOrCreateVanLocation(this.db, payload.toRepId, tenantId, accountId);

    // Package 3 slice C: ONE transaction for the whole creation —
    // both trips locked and settled-checked, sender stock checked
    // under lock, header + numbering + item snapshot rows + audit.
    // Previously the items were inserted after the header committed,
    // so a failure mid-items left a pending transfer with missing
    // lines that acceptance would then move partially.
    const totalQty = payload.items.reduce((s: number, it: any) => s + Number(it.qty || 0), 0);
    const created = await this.db.transaction().execute(async (trx) => {
      const trxAny = trx as unknown as Kysely<Record<string, Record<string, unknown>>>;

      const { fromTrip, toTrip } = await this.lockTransferTrips(trxAny, tenantId, {
        fromRepId,
        fromTripId: payload.fromTripId || null,
        toRepId: payload.toRepId,
        toTripId: payload.toTripId || null,
      });

      // Canonical lock order: products ascending, then the sender
      // location balances. Duplicate product lines aggregate for the
      // availability check so two lines cannot each pass against
      // the same units.
      const sortedItems = sortItemsByProductId(payload.items);
      const qtyByProduct = new Map<number, number>();
      for (const item of sortedItems) {
        const pid = Number(item.productId);
        qtyByProduct.set(pid, (qtyByProduct.get(pid) || 0) + Number(item.qty || 0));
      }
      const productById = new Map<number, any>();
      for (const pid of [...qtyByProduct.keys()].sort((a, b) => a - b)) {
        const prod = await trxAny
          .selectFrom('products')
          .select(['id', 'name', 'cost_price', 'retail_price'])
          .where('id', '=', pid)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();
        if (!prod) {
          throw new AppError(`الصنف رقم #${pid} غير موجود في النظام`, 'PRODUCT_NOT_FOUND', 404);
        }
        productById.set(pid, prod);
        const wanted = qtyByProduct.get(pid) || 0;
        if (wanted > 0) {
          const currentStock = await trxAny
            .selectFrom('product_location_stock')
            .select(['qty'])
            .where('product_id', '=', pid)
            .where('location_id', '=', fromVanLoc.id)
            .where('tenant_id', '=', tenantId)
            .forUpdate()
            .executeTakeFirst();
          const avail = Number(currentStock?.qty || 0);
          if (avail < wanted) {
            throw new AppError(
              `رصيد السيارة غير كافٍ لتحويل الصنف "${prod.name || pid}". المتوفر: ${avail}، المطلوب تحويله: ${wanted}`,
              'INSUFFICIENT_STOCK_FOR_TRANSFER',
              400,
            );
          }
        }
      }

      const tempDoc = `TMP-XFR-${Date.now()}`;
      const inserted = await trxAny
        .insertInto('van_stock_transfers')
        .values({
          tenant_id: tenantId,
          account_id: accountId,
          transfer_no: tempDoc,
          from_rep_id: fromRepId,
          // The resolved trips are stored, so acceptance adjusts
          // exactly these trips (never whichever trip happens to be
          // open when the receiver finally accepts).
          from_trip_id: fromTrip ? Number(fromTrip.id) : null,
          from_van_location_id: fromVanLoc.id,
          to_rep_id: payload.toRepId,
          to_trip_id: toTrip ? Number(toTrip.id) : null,
          to_van_location_id: toVanLoc.id,
          status: 'pending',
          total_items_count: payload.items.length,
          total_qty: totalQty,
          notes: payload.notes || null,
          client_tx_id: clientTxId,
          created_at: sql`NOW()`,
          updated_at: sql`NOW()`,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();

      const transferId = Number(inserted.id);
      const transferNo = await generateDailySequenceNumber(
        trxAny,
        this.db,
        'van_stock_transfers',
        'transfer_no',
        'XFR',
        tenantId,
      );

      await trxAny
        .updateTable('van_stock_transfers')
        .set({ transfer_no: transferNo })
        .where('id', '=', transferId)
        .where('tenant_id', '=', tenantId)
        .execute();

      for (const item of sortedItems) {
        const pid = Number(item.productId);
        const prod = productById.get(pid);
        await trxAny
          .insertInto('van_stock_transfer_items')
          .values({
            transfer_id: transferId,
            tenant_id: tenantId,
            product_id: pid,
            qty: Number(item.qty || 0),
            // Snapshot cost/price at creation: acceptance journals
            // and adjusts loaded_amount at these frozen values, so a
            // price change between create and accept cannot rewrite
            // the transfer's value.
            unit_cost: Number(prod?.cost_price || 0),
            unit_price: Number(prod?.retail_price || 0),
          })
          .execute();
      }

      // M18 (INV-REP-VAN-MONEY-AUDIT-ATTRIBUTION): the creation is
      // the money action (stock leaves the sender's van custody);
      // the acceptance writes its own custody movement when it
      // happens. In this same transaction, so a rolled-back creation
      // leaves no audit trace and a committed one always has it.
      // The actor is the sending rep's linked login, or null with
      // the rep named in the details when he has no linked login.
      // The function-check guards harnesses that pass a `{}` audit stub.
      if (this.audit && typeof this.audit.logWithExecutor === 'function') {
        const actorUserId = await resolveRepLinkedUserId(trxAny, tenantId, fromRepId);
        const fromRepRow = await trxAny
          .selectFrom('delivery_representatives')
          .select(['name'])
          .where('id', '=', Number(fromRepId))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        const fromRepName = fromRepRow?.name ? String(fromRepRow.name).trim() : `مندوب #${Number(fromRepId)}`;
        await this.audit.logWithExecutor(
          trx,
          'تحويل بضاعة بين سيارتي توزيع',
          `حوّل المندوب ${fromRepName} (#${Number(fromRepId)}) بضاعة ${transferNo} إلى المندوب #${Number(payload.toRepId)} (${payload.items.length} أصناف، ${totalQty} وحدات) بانتظار قبول المستلم`,
          { userId: actorUserId, tenantId, accountId },
          { eventCode: AUDIT_EVENT_CODES.VAN_INTER_VAN_TRANSFER },
        );
      }

      return { transferId, transferNo };
    });

    return {
      ok: true,
      transferId: created.transferId,
      transferNo: created.transferNo,
      status: 'pending',
    };
  }

  async acceptInterVanTransfer(tenantId: string, accountId: string, toRepId: number, transferId: number) {
    await this.db.transaction().execute(async (trx) => {
      const trxAny = trx as unknown as Kysely<Record<string, Record<string, unknown>>>;

      const transfer = await trxAny
        .selectFrom('van_stock_transfers')
        .selectAll()
        .where('id', '=', transferId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!transfer) {
        throw new AppError('طلب التحويل غير موجود', 'TRANSFER_NOT_FOUND', 404);
      }
      if (Number(transfer.to_rep_id) !== toRepId) {
        throw new AppError('غير مصرح لك بقبول هذا التحويل', 'UNAUTHORIZED_TRANSFER', 403);
      }
      if (transfer.status !== 'pending') {
        throw new AppError(`طلب التحويل تمت معالجته مسبقاً (${transfer.status})`, 'ALREADY_PROCESSED', 400);
      }

      // Package 3 slice C: both trips (stored ids, fallback the
      // rep's open trip) locked FOR UPDATE in this transaction and
      // required open/not settled — a transfer created before
      // settlement must not move stock or loaded_amount into a
      // settled trip when accepted after it.
      const { fromTrip, toTrip } = await this.lockTransferTrips(trxAny, tenantId, {
        fromRepId: Number(transfer.from_rep_id),
        fromTripId: transfer.from_trip_id ? Number(transfer.from_trip_id) : null,
        toRepId: Number(transfer.to_rep_id),
        toTripId: transfer.to_trip_id ? Number(transfer.to_trip_id) : null,
      });

      const items = await trxAny
        .selectFrom('van_stock_transfer_items')
        .selectAll()
        .where('transfer_id', '=', transferId)
        .where('tenant_id', '=', tenantId)
        .execute();

      const sortedItems = sortItemsByProductId(
        items.map((it: any) => ({
          productId: Number(it.product_id),
          qty: Number(it.qty),
          unitCost: Number(it.unit_cost || 0),
          unitPrice: Number(it.unit_price || 0),
        })),
      );

      let totalTransferRetailValue = 0;
      let totalTransferSnapshotCost = 0;

      for (const item of sortedItems) {
        const pid = Number(item.productId);
        const qty = Number(item.qty);
        if (qty <= 0) continue;

        // CANONICAL LOCK ORDER: Lock products first!
        const prod = await trxAny
          .selectFrom('products')
          .select(['id', 'name', 'retail_price', 'cost_price'])
          .where('id', '=', pid)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();

        const senderStock = await trxAny
          .selectFrom('product_location_stock')
          .select(['qty'])
          .where('product_id', '=', pid)
          .where('location_id', '=', Number(transfer.from_van_location_id))
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();

        const avail = Number(senderStock?.qty || 0);
        if (avail < qty) {
          throw new AppError(
            `رصيد السيارة المحوِّلة غير كافٍ للصنف "${prod?.name || pid}". المتوفر حالياً: ${avail}، المطلوب تحويله: ${qty}`,
            'INSUFFICIENT_STOCK_FOR_TRANSFER',
            400,
          );
        }

        // Snapshot values from creation; the live product price is
        // only a fallback for legacy lines stored without one.
        const unitPrice = item.unitPrice > 0 ? item.unitPrice : Number(prod?.retail_price || 0);
        const unitCost = item.unitCost;
        totalTransferRetailValue += qty * unitPrice;
        totalTransferSnapshotCost += qty * unitCost;

        await moveVanStock(trx, {
          productId: pid,
          delta: -qty,
          locationId: Number(transfer.from_van_location_id),
          tenantId,
          accountId,
          userId: null,
          movementType: 'van_transfer_out',
          note: `تحويل بضاعة بين سيارتين (${transfer.transfer_no})`,
          referenceType: 'van_stock_transfers',
          referenceId: Number(transfer.id),
          skipGlobalUpdate: false,
          unitCost,
        });

        // FEFO batches travel with stock on inter-van transfers so the receiving rep
        // can sell batch-tracked goods without hitting INVENTORY_FEFO_STOCK_UNAVAILABLE.
        await moveVanPharmacyBatchesHelper(
          trx as unknown as Kysely<Database>,
          { tenantId, accountId },
          pid,
          qty,
          Number(transfer.from_van_location_id),
          Number(transfer.to_van_location_id),
        );
        await moveVanInventoryBatches(
          trx as unknown as Kysely<Database>,
          { tenantId, accountId },
          pid,
          qty,
          Number(transfer.from_van_location_id),
          Number(transfer.to_van_location_id),
        );

        await moveVanStock(trx, {
          productId: pid,
          delta: qty,
          locationId: Number(transfer.to_van_location_id),
          tenantId,
          accountId,
          userId: null,
          movementType: 'van_transfer_in',
          note: `استلام بضاعة محولة من سيارة (${transfer.transfer_no})`,
          referenceType: 'van_stock_transfers',
          referenceId: Number(transfer.id),
          skipGlobalUpdate: false,
          unitCost,
        });
      }

      if (totalTransferRetailValue > 0) {
        // INV-VAN-TRANSFER-LOADED-AMOUNT-3DP: round the transfer
        // retail value at the tenant's book digits (3dp on a 3dp
        // tenant), not a hardcoded 2dp — the 2dp cut lost 0.001 per
        // accept on KWD tenants, and the trips' loaded_amount
        // (NUMERIC(15,2) until the 0338 widening) truncated it
        // again on write.
        const digits = currencyMoneyDigits(await tenantBaseCurrency(trx as unknown as Kysely<Database>, tenantId));
        const roundedRetail = roundMoney(totalTransferRetailValue, digits);
        // Package 3 slice C: the SAME rounded value leaves the
        // sender's stored trip and enters the receiver's stored
        // trip — no GREATEST(0, ...) clamp on the sender side. The
        // clamp silently destroyed value whenever the sender trip's
        // loaded_amount was smaller than the transfer (e.g. stock
        // loaded on a previous trip), while the receiver still
        // gained the full amount.
        if (fromTrip?.id) {
          await trxAny
            .updateTable('van_sales_trips')
            .set({
              loaded_amount: sql`COALESCE(loaded_amount, 0) - ${roundedRetail}`,
              updated_at: sql`NOW()`,
            })
            .where('id', '=', Number(fromTrip.id))
            .where('tenant_id', '=', tenantId)
            .execute();
        }
        if (toTrip?.id) {
          await trxAny
            .updateTable('van_sales_trips')
            .set({
              loaded_amount: sql`COALESCE(loaded_amount, 0) + ${roundedRetail}`,
              updated_at: sql`NOW()`,
            })
            .where('id', '=', Number(toTrip.id))
            .where('tenant_id', '=', tenantId)
            .execute();
        }
      }

      // Package 3 slice C: the inter-van journal — Dr 1140 at the
      // receiving van, Cr 1140 at the sending van, at snapshot
      // cost, source 'van_inter_van_transfer' / transfer id,
      // through the accounting module's canonical writer (period
      // lock + balance enforced there), in this same transaction.
      // Previously acceptance moved custody with no journal at all,
      // so location-level 1140 never followed the goods.
      if (totalTransferSnapshotCost > 0) {
        const vanLocations = await trxAny
          .selectFrom('stock_locations')
          .select(['id', 'branch_id'])
          .where('id', 'in', [Number(transfer.from_van_location_id), Number(transfer.to_van_location_id)])
          .where('tenant_id', '=', tenantId)
          .execute();
        const branchByLocation = new Map<number, number | null>(
          vanLocations.map((loc: any) => [Number(loc.id), loc.branch_id != null ? Number(loc.branch_id) : null]),
        );
        const adminUser = await trxAny
          .selectFrom('users')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where('is_active', '=', true)
          .orderBy('id', 'asc')
          .executeTakeFirst()
          .catch(() => null);
        const systemAuth = {
          userId: Number(adminUser?.id || 0),
          sessionId: 'van-sales-system',
          username: 'van-sales-system',
          role: 'admin' as const,
          permissions: ['accounting'],
          tenantId,
          accountId,
        };
        await this.accountingPosting.postVanStockTransfer(
          trx,
          fromTrip ? Number(fromTrip.id) : transferId,
          {
            sourceLocationId: Number(transfer.from_van_location_id),
            targetLocationId: Number(transfer.to_van_location_id),
            totalCost: totalTransferSnapshotCost,
            branchId: branchByLocation.get(Number(transfer.to_van_location_id)) ?? null,
            type: 'inter_van',
            repId: Number(transfer.from_rep_id),
            journalSourceType: 'van_inter_van_transfer',
            journalSourceId: transferId,
            creditLines: [
              {
                locationId: Number(transfer.from_van_location_id),
                totalCost: totalTransferSnapshotCost,
                branchId: branchByLocation.get(Number(transfer.from_van_location_id)) ?? null,
              },
            ],
          },
          systemAuth,
        );
      }

      // Conditional flip: the status predicate makes acceptance
      // atomic against a concurrent accept/reject — the loser
      // affects zero rows and fails closed, rolling its stock and
      // journal back with it.
      const flipped = await trxAny
        .updateTable('van_stock_transfers')
        .set({
          status: 'accepted',
          accepted_at: sql`NOW()`,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', transferId)
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'pending')
        .returning('id')
        .execute();
      if (flipped.length !== 1) {
        throw new AppError(`طلب التحويل تمت معالجته مسبقاً`, 'ALREADY_PROCESSED', 400);
      }

      // Acceptance audit row, same transaction: custody actually
      // changed hands here, so the receiver's acceptance is audited
      // like the sender's creation (M18 attribution).
      if (this.audit && typeof this.audit.logWithExecutor === 'function') {
        const actorUserId = await resolveRepLinkedUserId(trxAny, tenantId, toRepId);
        const toRepRow = await trxAny
          .selectFrom('delivery_representatives')
          .select(['name'])
          .where('id', '=', Number(toRepId))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        const toRepName = toRepRow?.name ? String(toRepRow.name).trim() : `مندوب #${Number(toRepId)}`;
        await this.audit.logWithExecutor(
          trx,
          'قبول تحويل بضاعة بين سيارتي توزيع',
          `قبل المندوب ${toRepName} (#${Number(toRepId)}) تحويل البضاعة ${transfer.transfer_no} من المندوب #${Number(transfer.from_rep_id)} واستلمها في سيارته`,
          { userId: actorUserId, tenantId, accountId },
          { eventCode: AUDIT_EVENT_CODES.VAN_INTER_VAN_TRANSFER },
        );
      }
    });

    return { ok: true, transferId, status: 'accepted' };
  }

  async rejectInterVanTransfer(tenantId: string, toRepId: number, transferId: number, reason?: string) {
    const transfer = await this.anyDb
      .selectFrom('van_stock_transfers')
      .selectAll()
      .where('id', '=', transferId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();

    if (!transfer) {
      throw new AppError('طلب التحويل غير موجود', 'TRANSFER_NOT_FOUND', 404);
    }
    if (Number(transfer.to_rep_id) !== toRepId) {
      throw new AppError('غير مصرح لك برفض هذا التحويل', 'UNAUTHORIZED_TRANSFER', 403);
    }
    if (transfer.status !== 'pending') {
      throw new AppError(`طلب التحويل تمت معالجته مسبقاً (${transfer.status})`, 'ALREADY_PROCESSED', 400);
    }

    // Conditional update: a concurrent accept/reject that landed
    // after the read above wins; this reject then affects zero
    // rows and fails closed instead of overwriting the decision.
    const flipped = await this.anyDb
      .updateTable('van_stock_transfers')
      .set({
        status: 'rejected',
        rejected_at: sql`NOW()`,
        notes: sql`concat(coalesce(notes, ''), ' [تم الرفض: ', ${reason || 'بواسطة المندوب المستلم'}::text, ']')`,
        updated_at: sql`NOW()`,
      })
      .where('id', '=', transferId)
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'pending')
      .returning('id')
      .execute();
    if (flipped.length !== 1) {
      throw new AppError(`طلب التحويل تمت معالجته مسبقاً`, 'ALREADY_PROCESSED', 400);
    }

    return { ok: true, transferId, status: 'rejected' };
  }

  async listInterVanTransfers(tenantId: string, filters?: { repId?: number; status?: string }) {
    let query = this.anyDb
      .selectFrom('van_stock_transfers as vst')
      .innerJoin('delivery_representatives as from_rep', (join: any) =>
        join.onRef('from_rep.id', '=', 'vst.from_rep_id').on('from_rep.tenant_id', '=', tenantId),
      )
      .innerJoin('delivery_representatives as to_rep', (join: any) =>
        join.onRef('to_rep.id', '=', 'vst.to_rep_id').on('to_rep.tenant_id', '=', tenantId),
      )
      .select([
        'vst.id',
        'vst.transfer_no as transferNo',
        'vst.from_rep_id as fromRepId',
        'from_rep.name as fromRepName',
        'vst.to_rep_id as toRepId',
        'to_rep.name as toRepName',
        'vst.status',
        sql<number>`cast(vst.total_items_count as integer)`.as('totalItemsCount'),
        sql<number>`cast(vst.total_qty as numeric)`.as('totalQty'),
        'vst.notes',
        'vst.created_at as createdAt',
        'vst.accepted_at as acceptedAt',
        'vst.rejected_at as rejectedAt',
      ])
      .where('vst.tenant_id', '=', tenantId);

    if (filters?.repId) {
      query = query.where((eb: any) =>
        eb.or([eb('vst.from_rep_id', '=', filters.repId), eb('vst.to_rep_id', '=', filters.repId)]),
      );
    }
    if (filters?.status) {
      query = query.where('vst.status', '=', filters.status);
    }

    const rows = await query.orderBy('vst.created_at', 'desc').limit(200).execute();

    const transferIds = rows.map((r: any) => Number(r.id));
    const itemsMap = new Map<number, any[]>();
    if (transferIds.length > 0) {
      const items = await this.anyDb
        .selectFrom('van_stock_transfer_items as vsti')
        .innerJoin('products as p', (join: any) =>
          join.onRef('p.id', '=', 'vsti.product_id').on('p.tenant_id', '=', tenantId),
        )
        .select([
          'vsti.transfer_id as transferId',
          'vsti.product_id as productId',
          'p.name as productName',
          'p.barcode as barcode',
          sql<number>`cast(vsti.qty as numeric)`.as('qty'),
          sql<number>`cast(vsti.unit_price as numeric)`.as('unitPrice'),
        ])
        .where('vsti.transfer_id', 'in', transferIds)
        .where('vsti.tenant_id', '=', tenantId)
        .execute();

      for (const it of items) {
        const tId = Number(it.transferId);
        const list = itemsMap.get(tId) || [];
        list.push(it);
        itemsMap.set(tId, list);
      }
    }

    return rows.map((r: any) => ({
      ...r,
      items: itemsMap.get(Number(r.id)) || [],
    }));
  }

  async getPeerReps(tenantId: string, currentRepId: number) {
    // INV-REP-SCOPED-DRIVER-READS (M19/D10): the peer list hides phone
    // numbers — a driver picking a transfer recipient needs the peer's
    // name and plate (the transfer modal labels options with exactly
    // those), never another rep's personal contact details. The phone
    // key is kept as an empty string so the existing response shape
    // (and the transfer modal) does not break.
    const rows = await this.anyDb
      .selectFrom('delivery_representatives')
      .select(['id', 'name', 'vehicle_plate'])
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .where('id', '!=', currentRepId)
      .orderBy('name', 'asc')
      .execute();

    return rows.map((r: any) => ({
      id: Number(r.id),
      name: r.name,
      phone: '',
      vehiclePlate: r.vehicle_plate || '',
    }));
  }
}

/*
 * Held sales (slice 4 of the sales-write split).
 * Pure move: saveHeldSale, deleteHeldSale, clearHeldSales, unchanged,
 * behind the SalesWriteService delegating facade. The facade owns the
 * stock/pricing helpers; this service receives them bound via
 * HeldSalesDeps, so the moved bodies are byte-identical to the originals.
 */
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits, roundMoney } from '../../accounting/engines/money-minor-units.engine';
import { Kysely, sql, type Transaction } from '../../../database/kysely';
import { AppError } from '../../../common/errors/app-error';
import { roundMoneyToTwoDecimals } from '../../../common/utils/financial-integrity';
import { getTenantTimezone } from '../../../common/utils/tenant-timezone.util';
import { AuditService, AUDIT_EVENT_CODES } from '../../../core/audit/audit.service';
import { buildSnapshotAuditText, type AuditSnapshotItem } from '../engines/cashier-peer-benchmark.engine';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { assertTenantOwnsIds } from '../../../core/tenant/assert-tenant-owns-ids';
import { Database } from '../../../database/database.types';
import { TransactionHelper } from '../../../database/helpers/transaction.helper';
import { HeldSaleDto } from '../dto/held-sale.dto';
import { fetchSaleUnitsByProduct, resolveVerifiedSaleUnit } from '../../../common/utils/sale-unit-multiplier.engine';
import { adoptListUnitPrice, loadSaleListLookup, resolveSaleLineAllowedPrice } from './sale-line-allowed-price';
import { SalesAuthorizationService } from './sales-authorization.service';
import { SalesQueryService } from './sales-query.service';

export type HeldSalesDeps = {
  db: Kysely<Database>;
  tx: TransactionHelper;
  audit: AuditService;
  authz: SalesAuthorizationService;
  query: SalesQueryService;
  assertDiscountChangeAllowed: (
    trx: Kysely<Database> | Transaction<Database>,
    auth: AuthContext,
    discount: number,
    managerPin?: string | null,
    subtotal?: number,
  ) => Promise<void>;
  assertUnitPriceChangeAllowed: (
    trx: Kysely<Database> | Transaction<Database>,
    auth: AuthContext,
    providedPrice: number,
    allowedPrice: number,
    productId: number,
    managerPin?: string,
    saleId?: number,
  ) => Promise<void>;
  getCurrentProductOffers: (
    trx: Kysely<Database> | Transaction<Database>,
    productId: number,
    tenantId: string,
  ) => Promise<any[]>;
};

export class HeldSalesService {
  private readonly db: Kysely<Database>;
  private readonly tx: TransactionHelper;
  private readonly audit: AuditService;
  private readonly authz: SalesAuthorizationService;
  private readonly query: SalesQueryService;
  private readonly assertDiscountChangeAllowed: HeldSalesDeps['assertDiscountChangeAllowed'];
  private readonly assertUnitPriceChangeAllowed: HeldSalesDeps['assertUnitPriceChangeAllowed'];
  private readonly getCurrentProductOffers: HeldSalesDeps['getCurrentProductOffers'];

  constructor(deps: HeldSalesDeps) {
    this.db = deps.db;
    this.tx = deps.tx;
    this.audit = deps.audit;
    this.authz = deps.authz;
    this.query = deps.query;
    this.assertDiscountChangeAllowed = deps.assertDiscountChangeAllowed;
    this.assertUnitPriceChangeAllowed = deps.assertUnitPriceChangeAllowed;
    this.getCurrentProductOffers = deps.getCurrentProductOffers;
  }

  async saveHeldSale(payload: HeldSaleDto, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const heldSaleId = await this.tx.runInTransaction(this.db, async (trx) => {
      const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, scope.tenantId));
      // P7 (single-server-clock rule): offer windows are evaluated in
      // the TENANT day — resolve the zone once per held sale on this
      // transaction handle and pass it to the shared selector.
      const businessTimezone = await getTenantTimezone(trx, scope.tenantId);
      const items = (Array.isArray(payload.items) ? payload.items : [])
        .map((item) => ({
          productId: Number(item.productId || 0),
          productName: String(item.name || '').trim(),
          qty: Number(item.qty || 0),
          unitPrice: Number(item.price || 0),
          unitName: String(item.unitName || 'قطعة').trim() || 'قطعة',
          unitMultiplier: Number(item.unitMultiplier || 1) || 1,
          priceType: (['retail', 'wholesale', 'half_wholesale', 'credit'].includes(item.priceType as string)
            ? item.priceType
            : 'retail') as 'retail' | 'wholesale' | 'half_wholesale' | 'credit',
          notes: String(item.notes || '').trim(),
          modifiers: item.modifiers || [],
          seatNumber: item.seatNumber ? Number(item.seatNumber) : undefined,
          course: item.course ? String(item.course).trim() : undefined,
          /* INV-REST-HOLD-RECALL-TRUTH (R5-B): the item fields the old
           * hold dropped. They ride in the modifiers JSON envelope. */
          lineKey: item.lineKey ? String(item.lineKey) : undefined,
          unitId: item.unitId ? String(item.unitId) : undefined,
          serials: Array.isArray(item.serials) ? item.serials.map((entry) => String(entry)) : undefined,
          originalPrice: item.originalPrice != null ? Number(item.originalPrice) : undefined,
          offerDiscount: item.offerDiscount != null ? Number(item.offerDiscount) : undefined,
          /* INV-POS-LINE-DISCOUNT: the per-line discount rides the same
           * R5-B envelope as offerDiscount — a held line keeps its own
           * discount, so recall + submit posts the price the cashier
           * agreed instead of silently re-adding it. */
          lineDiscount: item.lineDiscount != null ? Number(item.lineDiscount) : undefined,
          offerName: item.offerName ? String(item.offerName) : undefined,
          isWeighted: item.isWeighted != null ? Boolean(item.isWeighted) : undefined,
          quantityChunks: Array.isArray(item.quantityChunks)
            ? item.quantityChunks.map((entry) => Number(entry))
            : undefined,
        }))
        .filter((entry) => entry.productId > 0 && entry.qty > 0);

      if (!items.length)
        throw new AppError('Held draft must include at least one item', 'HELD_DRAFT_ITEMS_REQUIRED', 400);
      // The same inputs a sale judges prices with, read once for the draft.
      const productIds = items.map((item) => item.productId);
      const customer = payload.customerId
        ? await trx
            .selectFrom('customers')
            .select(['customer_type'])
            .where('id', '=', Number(payload.customerId))
            .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
            .executeTakeFirst()
        : undefined;
      const saleUnitsByProduct = await fetchSaleUnitsByProduct(trx, scope.tenantId, productIds);
      const categoryRows = await trx
        .selectFrom('products as p')
        .select(['p.id', sql<string | null>`to_jsonb(p)->>'category_id'`.as('category_id')])
        .where('p.id', 'in', productIds)
        .where(sql<boolean>`p.tenant_id = ${scope.tenantId}`)
        .execute();
      const categoryByProduct = new Map(categoryRows.map((row) => [Number(row.id), row.category_id]));
      const listLookup = await loadSaleListLookup(trx, scope.tenantId, payload.customerId, categoryRows);

      for (const item of items) {
        let finalProductName = item.productName;
        const product = await trx
          .selectFrom('products as p')
          .leftJoin('manufacturing_boms as b', (join: any) =>
            join
              .onRef('b.product_id', '=', 'p.id')
              .onRef('b.tenant_id', '=', 'p.tenant_id')
              .on('b.is_active', '=', true),
          )
          .select([
            'p.id',
            'p.retail_price',
            'p.wholesale_price',
            'p.half_wholesale_price',
            'p.credit_price',
            'p.cost_price',
            'p.item_type',
            'b.id as bom_id',
          ])
          .where('p.id', '=', item.productId)
          .where(sql<boolean>`p.tenant_id = ${scope.tenantId}`)
          .where('p.is_active', '=', true)
          .executeTakeFirst();

        if (!product) throw new AppError(`Product #${item.productId} not found`, 'PRODUCT_NOT_FOUND', 404);

        if (product.bom_id) {
          const bomLines = await trx
            .selectFrom('manufacturing_bom_lines as l')
            .innerJoin('manufacturing_boms as b', (join: any) =>
              join.onRef('b.id', '=', 'l.bom_id').on('b.tenant_id', '=', scope.tenantId),
            )
            .innerJoin('products as p', (join: any) =>
              join.onRef('p.id', '=', 'l.component_product_id').on('p.tenant_id', '=', scope.tenantId),
            )
            .select('p.name')
            .where('l.bom_id', '=', Number(product.bom_id))
            .where('l.tenant_id', '=', scope.tenantId)
            .execute();

          if (bomLines.length > 0) {
            finalProductName = `${item.productName} (${bomLines.map((l) => l.name).join(' + ')})`;
          }
        }
        item.productName = finalProductName;

        if (product.item_type === 'service') {
          item.unitMultiplier = 1;
        } else {
          const unit = resolveVerifiedSaleUnit(item.productId, saleUnitsByProduct.get(item.productId) || [], item);
          item.unitMultiplier = unit.multiplier;
        }
        const activeOffers = await this.getCurrentProductOffers(trx, item.productId, scope.tenantId);
        const linePrice = await resolveSaleLineAllowedPrice({
          trx,
          tenantId: scope.tenantId,
          customerType: customer?.customer_type,
          paymentType: payload.paymentType,
          lookup: listLookup,
          product: { ...product, category_id: categoryByProduct.get(item.productId) },
          unitMultiplier: item.unitMultiplier,
          offers: activeOffers,
          qty: item.qty,
          businessTimezone,
          moneyDigits,
        });
        item.priceType = linePrice.priceType;
        item.unitPrice = adoptListUnitPrice(linePrice, item.unitPrice);
        await this.assertUnitPriceChangeAllowed(
          trx,
          auth,
          item.unitPrice,
          linePrice.allowedUnitPrice,
          item.productId,
          payload.managerPin,
        );
      }

      /* INV-POS-LINE-DISCOUNT: the hold gate counts line discounts
       * exactly like createSale does — holding a discounted draft is
       * granting the discount, not deferring it. */
      const heldLineDiscountTotal = roundMoney(
        items.reduce((sum, item) => sum + Number((item as { lineDiscount?: number }).lineDiscount || 0), 0),
        moneyDigits,
      );
      // The cap is measured on the net after line discounts, as at sale.
      const heldNetSubtotal = items.reduce((sum, item) => {
        const modifiers = (Array.isArray(item.modifiers) ? item.modifiers : []) as Array<{
          price?: unknown;
          qty?: unknown;
        }>;
        const modifiersTotal = modifiers.reduce((acc, mod) => acc + Number(mod.price || 0) * Number(mod.qty || 1), 0);
        const gross = item.qty * (item.unitPrice + modifiersTotal);
        return roundMoney(
          sum + roundMoney(Math.max(0, gross - Number(item.lineDiscount || 0)), moneyDigits),
          moneyDigits,
        );
      }, 0);
      await this.assertDiscountChangeAllowed(
        trx,
        auth,
        roundMoney(Number(payload.discount || 0) + heldLineDiscountTotal, moneyDigits),
        payload.managerPin,
        heldNetSubtotal,
      );

      type SalePaymentChannel = 'cash' | 'card' | 'wallet' | 'instapay' | 'mixed' | 'credit';
      const rawRequestedChannel = String(payload.paymentChannel || '').trim();
      const requestedChannel: SalePaymentChannel | '' = (
        ['cash', 'card', 'wallet', 'instapay', 'mixed', 'credit'] as const
      ).includes(rawRequestedChannel as SalePaymentChannel)
        ? (rawRequestedChannel as SalePaymentChannel)
        : '';
      const paymentType = payload.paymentType === 'credit' ? 'credit' : 'cash';
      const cashAmount = paymentType === 'credit' ? 0 : Math.max(0, Number(payload.cashAmount || 0));
      const cardAmount = paymentType === 'credit' ? 0 : Math.max(0, Number(payload.cardAmount || 0));
      const transferAmount = paymentType === 'credit' ? 0 : Math.max(0, Number(payload.transferAmount || 0));
      const paidAmount =
        paymentType === 'credit' ? 0 : roundMoney(cashAmount + cardAmount + transferAmount, moneyDigits);

      const paymentChannel: 'cash' | 'card' | 'wallet' | 'instapay' | 'mixed' | 'credit' =
        paymentType === 'credit'
          ? 'credit'
          : (() => {
              if (requestedChannel === 'wallet' || requestedChannel === 'instapay') return requestedChannel;
              const hasCash = cashAmount > 0.0001;
              const hasCard = cardAmount > 0.0001;
              const hasTransfer = transferAmount > 0.0001;

              if ((hasCash && hasCard) || (hasCash && hasTransfer) || (hasCard && hasTransfer)) return 'mixed';
              if (hasCard) return 'card';
              if (hasTransfer) return 'wallet';
              if (requestedChannel === 'card') return 'card';
              return 'cash';
            })();

      const heldTableNumber = String(payload.tableNumber || '').trim();
      // INV-REST-PAID-GATES-2 (R4-D, I42): one open held draft per
      // table. A held row IS the open draft (recall/complete deletes
      // it), so an existing row for the same tenant + table blocks a
      // second hold. The branch is matched when the payload names
      // one; without a branch any open draft on that table blocks.
      if (heldTableNumber) {
        let occupantQuery = trx
          .selectFrom('held_sales')
          .select('id')
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .where('table_number', '=', heldTableNumber);
        if (payload.branchId) {
          occupantQuery = occupantQuery.where('branch_id', '=', Number(payload.branchId));
        }
        const occupant = await occupantQuery.executeTakeFirst();
        if (occupant) {
          throw new AppError(`الطاولة ${heldTableNumber} مشغولة بالفعل بطلب محفوظ.`, 'HELD_DRAFT_TABLE_OCCUPIED', 409);
        }
      }

      await assertTenantOwnsIds(trx, scope.tenantId, [
        { table: 'customers', ids: [payload.customerId] },
        { table: 'branches', ids: [payload.branchId] },
        { table: 'stock_locations', ids: [payload.locationId] },
        { table: 'delivery_representatives', ids: [payload.deliveryRepId] },
        { table: 'online_orders', ids: [payload.onlineOrderId] },
      ]);

      const heldInsert = await trx
        .insertInto('held_sales')
        .values({
          customer_id: payload.customerId ? Number(payload.customerId) : null,
          payment_type: paymentType,
          payment_channel: paymentChannel,
          paid_amount: paidAmount,
          cash_amount: cashAmount,
          card_amount: cardAmount,
          discount: Number(payload.discount || 0),
          delivery_fee: Number(payload.deliveryFee || 0),
          note: String(payload.note || '').trim(),
          search: String(payload.search || '').trim(),
          table_number: String(payload.tableNumber || '').trim(),
          order_type: String(payload.orderType || 'takeaway').trim(),
          price_type: payload.priceType === 'wholesale' ? 'wholesale' : 'retail',
          branch_id: payload.branchId ? Number(payload.branchId) : null,
          location_id: payload.locationId ? Number(payload.locationId) : null,
          delivery_rep_id: payload.deliveryRepId ? Number(payload.deliveryRepId) : null,
          /* INV-REST-HOLD-RECALL-TRUTH (R5-B): persist the stated
           * collection status whenever the hold names one — the old code
           * stored it only when a rep was set, so a prepaid_online order
           * with no rep yet came back as COD. */
          collection_status: payload.collectionStatus ? String(payload.collectionStatus) : null,
          /* INV-REST-HOLD-RECALL-TRUTH (R5-B, 0310 columns): the header
           * fields the old hold dropped. */
          tip_amount: Number(payload.tipAmount || 0),
          loyalty_points_redeemed: Number(payload.loyaltyPointsRedeemed || 0),
          pager_number: payload.pagerNumber ? String(payload.pagerNumber).trim() : null,
          delivery_fee_mode: payload.deliveryFeeMode ? String(payload.deliveryFeeMode) : null,
          online_order_id: payload.onlineOrderId ? Number(payload.onlineOrderId) : null,
          dining_course: payload.diningCourse ? String(payload.diningCourse).trim() : null,
          guest_count: payload.guestCount != null ? Number(payload.guestCount) : null,
          guest_check_printed_at: payload.guestCheckPrintedAt ? String(payload.guestCheckPrintedAt) : null,
          created_by: auth.userId,
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
        } as any)
        .returning('id')
        .executeTakeFirstOrThrow();

      const id = Number(heldInsert.id);
      for (const item of items) {
        const itemModifiers = item.modifiers || [];
        /* INV-REST-HOLD-RECALL-TRUTH (R5-B): the held line fields ride in
         * the existing modifiers JSON envelope (the seat/course precedent
         * below) — no second migration. isWeighted:false and
         * offerDiscount:0 are real values, so presence is tested with
         * != null / length, never truthiness. */
        const heldMeta: Record<string, unknown> = {
          ...(item.lineKey ? { lineKey: item.lineKey } : {}),
          ...(item.unitId ? { unitId: item.unitId } : {}),
          ...(Array.isArray(item.serials) && item.serials.length ? { serials: item.serials } : {}),
          ...(item.originalPrice != null ? { originalPrice: item.originalPrice } : {}),
          ...(item.offerDiscount != null ? { offerDiscount: item.offerDiscount } : {}),
          ...(item.lineDiscount != null ? { lineDiscount: item.lineDiscount } : {}),
          ...(item.offerName ? { offerName: item.offerName } : {}),
          ...(item.isWeighted != null ? { isWeighted: item.isWeighted } : {}),
          ...(Array.isArray(item.quantityChunks) && item.quantityChunks.length
            ? { quantityChunks: item.quantityChunks }
            : {}),
        };
        const hasHeldMeta = Object.keys(heldMeta).length > 0;
        const hasExtraMeta = item.seatNumber != null || Boolean(item.course) || hasHeldMeta;
        const finalModifiers = hasExtraMeta
          ? {
              mods: Array.isArray(itemModifiers) ? itemModifiers : [],
              ...(item.seatNumber != null ? { seatNumber: item.seatNumber } : {}),
              ...(item.course ? { course: item.course } : {}),
              ...(hasHeldMeta ? { held: heldMeta } : {}),
            }
          : itemModifiers;

        await trx
          .insertInto('held_sale_items')
          .values({
            held_sale_id: id,
            product_id: item.productId,
            product_name: item.productName,
            qty: item.qty,
            unit_price: item.unitPrice,
            unit_name: item.unitName,
            unit_multiplier: item.unitMultiplier,
            price_type: item.priceType as 'retail' | 'wholesale' | 'half_wholesale' | 'credit',
            notes: item.notes || '',
            modifiers: JSON.stringify(finalModifiers),
            tenant_id: scope.tenantId,
            account_id: scope.accountId,
          })
          .execute();
      }

      // Audit inside the transaction: a failure rolls the held sale
      // back instead of erroring after it committed.
      await this.audit.logWithExecutor(
        trx,
        'حفظ فاتورة معلقة',
        `تم حفظ فاتورة معلقة #${id} بواسطة ${auth.username}`,
        auth,
      );
      return id;
    });
    return { ok: true, heldSales: (await this.query.listHeldSales(auth)).heldSales };
  }

  async deleteHeldSale(
    id: number,
    auth: AuthContext,
    options?: { recalled?: boolean },
  ): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const heldSale = await this.db
      .selectFrom('held_sales')
      .select(['id', 'created_by', 'branch_id', 'discount', 'delivery_fee', 'table_number'])
      .where('id', '=', id)
      .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
      .executeTakeFirst();
    if (!heldSale || !this.authz.canAccessHeldSale(auth, heldSale)) {
      throw new AppError('Held sale not found', 'HELD_SALE_NOT_FOUND', 404);
    }

    const heldItems = await this.db
      .selectFrom('held_sale_items')
      .select(['product_id', 'product_name', 'qty', 'unit_price', 'unit_name'])
      .where('held_sale_id', '=', id)
      .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
      .execute();

    const snapshotItems: AuditSnapshotItem[] = heldItems.map((it) => {
      const qty = Number(it.qty || 0);
      const unitPrice = Number(it.unit_price || 0);
      return {
        ...(it.product_id ? { productId: Number(it.product_id) } : {}),
        productName: String(it.product_name || 'صنف'),
        qty,
        unitName: String(it.unit_name || 'قطعة'),
        unitPrice,
        lineTotal: roundMoneyToTwoDecimals(qty * unitPrice),
      };
    });
    const subtotal = snapshotItems.reduce((sum, it) => sum + it.lineTotal, 0);
    const total = roundMoneyToTwoDecimals(
      Math.max(0, subtotal - Number(heldSale.discount || 0) + Number(heldSale.delivery_fee || 0)),
    );

    // Delete, POS security event and audit row commit together: an
    // audit failure rolls the deletion back instead of erroring after
    // the held sale already disappeared unaudited.
    await this.tx.runInTransaction(this.db, async (trx) => {
      await trx
        .deleteFrom('held_sales')
        .where('id', '=', id)
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .execute();

      // Legitimate recall-to-cart removes the parked row so it is never billed twice;
      // only genuine abandonment/deletion of a held draft is a security event.
      if (options?.recalled === true) {
        return;
      }

      if (snapshotItems.length > 0 && typeof (trx as unknown as { insertInto?: unknown }).insertInto === 'function') {
        await trx
          .insertInto('pos_audit_events')
          .values({
            tenant_id: scope.tenantId,
            account_id: scope.accountId,
            event_type: 'held_sale_delete',
            user_id: auth.userId,
            sale_id: null,
            product_id: null,
            amount: total,
            reason: `حذف فاتورة معلقة #${id}`,
            metadata: {
              heldSaleId: id,
              branchId: heldSale.branch_id,
              tableNumber: heldSale.table_number || undefined,
              cartItemsCount: snapshotItems.length,
              items: snapshotItems,
              username: auth.username,
            },
          })
          .execute();
      }

      const auditDetails = buildSnapshotAuditText(
        [
          `تم حذف فاتورة معلقة #${id} بواسطة ${auth.username}`,
          `الإجمالي: ${total}`,
          `عدد العناصر: ${snapshotItems.length}`,
        ],
        snapshotItems,
      );
      await this.audit.logWithExecutor(trx, 'حدث أمني - حذف فاتورة معلقة', auditDetails, auth, {
        eventCode: AUDIT_EVENT_CODES.POS_HELD_SALE_DELETED,
      });
    });
    return { ok: true, heldSales: (await this.query.listHeldSales(auth)).heldSales };
  }

  async clearHeldSales(auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const canManageHeldSales = this.authz.canManageHeldSales(auth);
    const ownerUserId = this.authz.heldSaleOwnerUserId(auth);

    const targetHeldSales = await this.db
      .selectFrom('held_sales')
      .select(['id', 'branch_id', 'discount', 'delivery_fee'])
      .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
      .$if(!canManageHeldSales, (qb) => qb.where('created_by', '=', ownerUserId ?? -1))
      .execute();

    const targetIds = targetHeldSales.map((h) => Number(h.id)).filter((id) => id > 0);
    const heldItems = targetIds.length
      ? await this.db
          .selectFrom('held_sale_items')
          .select(['held_sale_id', 'product_id', 'product_name', 'qty', 'unit_price', 'unit_name'])
          .where('held_sale_id', 'in', targetIds)
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .execute()
      : [];

    const snapshotItems: AuditSnapshotItem[] = heldItems.map((it) => {
      const qty = Number(it.qty || 0);
      const unitPrice = Number(it.unit_price || 0);
      return {
        ...(it.product_id ? { productId: Number(it.product_id) } : {}),
        productName: String(it.product_name || 'صنف'),
        qty,
        unitName: String(it.unit_name || 'قطعة'),
        unitPrice,
        lineTotal: roundMoneyToTwoDecimals(qty * unitPrice),
      };
    });
    const totalValue = roundMoneyToTwoDecimals(snapshotItems.reduce((sum, it) => sum + it.lineTotal, 0));

    // Delete, POS security event and audit row commit together: an
    // audit failure rolls the clear back instead of erroring after
    // the held sales already disappeared unaudited.
    await this.tx.runInTransaction(this.db, async (trx) => {
      const result = await trx
        .deleteFrom('held_sales')
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .$if(!canManageHeldSales, (qb) => qb.where('created_by', '=', ownerUserId ?? -1))
        .execute();
      const deletedCount = Number(result?.[0]?.numDeletedRows ?? targetIds.length);
      const scopeLabel = canManageHeldSales ? 'privileged broader management' : 'own held sales';
      const countLabel = Number.isFinite(deletedCount) ? ` | deletedCount=${deletedCount}` : '';

      if (targetIds.length > 0 && typeof (trx as unknown as { insertInto?: unknown }).insertInto === 'function') {
        await trx
          .insertInto('pos_audit_events')
          .values({
            tenant_id: scope.tenantId,
            account_id: scope.accountId,
            event_type: 'held_sale_delete',
            user_id: auth.userId,
            sale_id: null,
            product_id: null,
            amount: totalValue,
            reason: `حذف كل الفواتير المعلقة (${targetIds.length} فاتورة)`,
            metadata: {
              deletedHeldSaleIds: targetIds,
              cartItemsCount: snapshotItems.length,
              items: snapshotItems.slice(0, 60),
              username: auth.username,
            },
          })
          .execute();
      }

      const auditDetails = buildSnapshotAuditText(
        [
          `تم حذف كل الفواتير المعلقة بواسطة ${auth.username} | scope=${scopeLabel}${countLabel}`,
          `الإجمالي: ${totalValue}`,
          `عدد العناصر: ${snapshotItems.length}`,
        ],
        snapshotItems,
      );
      await this.audit.logWithExecutor(trx, 'حدث أمني - حذف كل الفواتير المعلقة', auditDetails, auth, {
        eventCode: targetIds.length > 0 ? AUDIT_EVENT_CODES.POS_HELD_SALE_DELETED : undefined,
      });
    });
    return { ok: true, heldSales: (await this.query.listHeldSales(auth)).heldSales };
  }
}

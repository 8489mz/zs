import { sql, type Kysely } from '../../../../database/kysely';
import { AUDIT_EVENT_CODES, type AuditService } from '../../../../core/audit/audit.service';
import { AppError } from '../../../../common/errors/app-error';
import { applyCustomerSubledgerEntry } from '../../../../common/utils/partner-ledger-writer';
import { assertBusinessAccountingDate, tenantBaseCurrency, currencyMoneyDigits, roundMoney, type MoneyDigits, type AccountingPostingService } from '../../../accounting/accounting-door';
import { evaluateCreditLimitCheck, evaluateFieldCardPayment } from '../../van-trip-reconciliation.engine';
import { resolveVanMoneyAuditActor } from '../van-common.util';
import { isVanFeatureEnabled } from '../van-feature-lock.helper';
import { assertRouteGate } from '../../../../common/utils/rep-route-gate';
import {
  extractCoordinatesFromCustomerLocation, evaluateGeofenceCompliance, isValidCoordinatePair,
  loadRepPermissions, getVanRepDiscountCapPercent, getCashDiscountPercent,
} from '../../rep-target.engine';
import { evaluateAppliedPriceListLine, findBelowFloorSaleItems, isOfferActive, pickBestApplicableOffer, resolvePriceListDiscountCap } from '../../../sales/helpers/sales-write.helper';
import { getTenantTimezone, todayTenantDate } from '../../../../common/utils/tenant-timezone.util';
import { offlineSaleTimestamps } from '../../../cash-drawer/helpers/cash-drawer.helper';
import { validateVanOfflineCreatedAt } from '../../van-offline-timestamps.helper';
import { resolveSaleTaxRate } from '../../../sales/engines/sale-tax-rate.engine';
import { fetchSaleUnitsByProduct, resolveVerifiedSaleUnit } from '../../../../common/utils/sale-unit-multiplier.engine';
import { allocateVanSaleLinePricing } from '../../../sales/engines/invoice-discount.engine';
import { resolvePriceListContext, resolveListEffectivePrice } from '../../../sales/engines/price-list-resolution.engine';
import { computeInvoiceTotals } from '../../../../common/utils/invoice-totals';
import type { Database } from '../../../../database/database.types';
import type { VanFraudRadarService } from '../van-fraud-radar.service';
import type { VanFieldSalesDeps } from '../van-field-sales.service';
import type { ExecuteFieldSaleInternalPayload } from './van-field-sales-types';
import { VanBonusEntitlementGate } from './van-bonus-entitlement-gate.helper';
import { recordSaleLocationLearning } from '../van-customer-location.helper';
import { assertCustomerPhoneIsNotRepPhone } from '../../../../common/utils/rep-linked-user.util';
import { findTenantCustomerByPhoneOrName } from '../../../../common/utils/customer-credit-permissions.util';
import { loadCustomerOverdueFromLedger } from '../../../../common/utils/customer-overdue-ledger.util';

export class ExecuteFieldSaleInternalSlice {
  private readonly db: Kysely<Database>;
  private readonly audit: AuditService;
  private readonly accountingPosting: AccountingPostingService;
  private readonly vanFraudRadarService: VanFraudRadarService;
  private readonly deductVanSalePharmacyBatches: (...args: any[]) => any;
  private readonly deductVanSaleInventoryBatches: (...args: any[]) => any;
  private readonly generateDailySequenceNumber: (...args: any[]) => any;
  private readonly moveVanStock: (...args: any[]) => any;
  private readonly resolveSystemAuthContext: (...args: any[]) => any;
  private readonly sortItemsByProductId: <T extends { productId: number }>(items: T[]) => T[];
  private readonly verifySupervisorPin: (...args: any[]) => any;

  constructor(deps: VanFieldSalesDeps) {
    this.db = deps.db;
    this.audit = deps.audit;
    this.accountingPosting = deps.accountingPosting;
    this.vanFraudRadarService = deps.vanFraudRadarService;
    this.deductVanSalePharmacyBatches = deps.deductVanSalePharmacyBatches;
    this.deductVanSaleInventoryBatches = deps.deductVanSaleInventoryBatches;
    this.generateDailySequenceNumber = deps.generateDailySequenceNumber;
    this.moveVanStock = deps.moveVanStock;
    this.resolveSystemAuthContext = deps.resolveSystemAuthContext;
    this.sortItemsByProductId = deps.sortItemsByProductId;
    this.verifySupervisorPin = deps.verifySupervisorPin;
  }

  private get anyDb(): any {
    return this.db;
  }

  public async executeFieldSaleInternal(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: ExecuteFieldSaleInternalPayload,
  ) {

    // INV-VAN-OFFLINE-TIMESTAMPS: the gate runs first, before any read — a tampered
    // or stale offline stamp fails fast and writes nothing.
    const offlineCreatedAt = validateVanOfflineCreatedAt(payload.offlineCreatedAt);
    const trip = await this.anyDb
      .selectFrom('van_sales_trips as vt')
      .leftJoin('stock_locations as van', (join: any) => join.onRef('van.id', '=', 'vt.van_location_id').onRef('van.tenant_id', '=', 'vt.tenant_id'))
      .select(['vt.id', 'vt.van_location_id', 'vt.status', 'van.branch_id as vanBranchId'])
      .where('vt.id', '=', payload.tripId)
      .where('vt.tenant_id', '=', tenantId)
      .where('vt.rep_id', '=', repId)
      .executeTakeFirst();

    if (!trip || trip.status !== 'open') {
      throw new AppError('رحلة التوزيع المحددة مغلقة أو غير صالحة', 'INVALID_TRIP', 400);
    }

    let vanLocId = Number(trip.van_location_id);
    let branchId = trip.vanBranchId ? Number(trip.vanBranchId) : null;

    let resolvedCustomerId: number | null = payload.customerId ? Number(payload.customerId) : null;
    let customerName = payload.customerName || 'عميل نقدي ميداني';
    // INV-VAN-FIELD-SALE-WHOLESALE-PRICE: the customer's type drives the price branch
    // below, so it is loaded BEFORE the item loop (the in-transaction customer read is after the loop — too late).
    let customerType: string | null = null;

    const trimmedCustomerName = String(payload.customerName || '').trim();
    const isCreditOrSplit = payload.paymentMethod === 'credit' || payload.paymentMethod === 'split';
    if (isCreditOrSplit && !resolvedCustomerId && (!trimmedCustomerName || trimmedCustomerName === 'عميل نقدي ميداني')) {
      throw new AppError('البيع الآجل أو المجزأ يتطلب تحديد أو إدخال اسم العميل / المحل', 'CREDIT_REQUIRES_CUSTOMER', 400);
    }

    let isNewCustomer = false;
    // Owner decision 2026-12-24: cross-rep customer sale posts; the
    // alert is recorded inside the sale transaction below.
    let crossRepServingIds: number[] = [];
    if (!resolvedCustomerId && payload.customerName && payload.customerName.trim() && payload.customerName !== 'عميل نقدي ميداني') {
      // Van Package 4 slice B (P1-08): the shared tenant-scoped match
      // — phone-normalized first, then exact name — instead of the
      // exact-name-only lookup that duplicated a shop typed with a
      // country-prefix phone and missed the phone identity entirely.
      const existing = await findTenantCustomerByPhoneOrName(this.anyDb, tenantId, {
        phone: payload.customerPhone,
        name: payload.customerName.trim(),
      });

      if (existing) {
        resolvedCustomerId = Number(existing.id);
        customerName = existing.name;
        customerType = (existing).customer_type || null;
        const routeGate = await assertRouteGate(this.anyDb, repId, tenantId, resolvedCustomerId);
        if (routeGate.crossRep) crossRepServingIds = routeGate.servingRepIds;
      } else {
        isNewCustomer = true;
        customerName = payload.customerName.trim();
      }
    } else if (resolvedCustomerId) {
      const cust = await this.anyDb
        .selectFrom('customers')
        .select(['name', 'metadata', 'customer_type'])
        .where('id', '=', resolvedCustomerId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!cust) throw new AppError('العميل غير موجود', 'CUSTOMER_NOT_FOUND', 404);
      customerName = cust.name;
      customerType = (cust).customer_type || null;

      // F3 + owner decision 2026-12-24: another rep's customer no
      // longer blocks (assigned rep may be sick); the sale posts and
      // a manager alert is recorded. Selling by customerId NEVER
      // auto-appends this rep to the customer's assignment.
      const routeGate = await assertRouteGate(this.anyDb, repId, tenantId, resolvedCustomerId);
      if (routeGate.crossRep) crossRepServingIds = routeGate.servingRepIds;
    }

    let docNo = '';
    let totalSale = 0;
    let subtotalSale = 0;
    let discountSale = 0;
    // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the rep-granted discount accumulated over
    // the lines (explicit line discounts + lowered-price deltas below the authorized price),
    // and the authorized pre-discount gross it is measured against. Offers never enter
    // repLineDiscountTotal: they are system discounts, measured into systemAuthorizedPrice before this.
    let repLineDiscountTotal = 0;
    let capBaseTotal = 0;
    // INV-VAN-PRICE-LIST-WIRING: the SYSTEM cash discount for this
    // sale (computed in the cash branch, after the rep-cap check).
    let systemCashDiscountAmount = 0;
    let createdSaleId = 0;
    let cashPaid = 0;
    let creditOwed = 0;
    // Hoisted so the return echo below the transaction uses the same
    // helper; assigned inside the callback, on the transaction handle.
    let toBookMoney: (value: unknown) => number = (value) => Number(value ?? 0);

    // H9 (D4): load the acting rep's permission flags ONCE, here on
    // the pool handle BEFORE the transaction starts. The flags are
    // read-only config, and the discount + credit-limit gates below
    // reuse these loaded flags. A flags read must never run inside
    // the open transaction: in Postgres ANY error aborts the
    // transaction, and the catch in loadRepPermissions (a schema
    // without a permissions column) could not un-abort it — the sale
    // would then fail with 25P02 at the next statement, which is
    // exactly what the book-digits spec's 3dp cash-discount case hit
    // before this hoist.
    const repFlags = await loadRepPermissions(this.anyDb, tenantId, repId);

    // Van Package 4 slice B (P1-08): auto-creating a customer inside
    // a field sale is customer creation — the can_add_customers flag
    // gates it exactly like the driver-create path. No PIN is demanded
    // for a new customer (standing decision); the flag + rep identity
    // are the gate.
    if (isNewCustomer && !repFlags.can_add_customers) {
      throw new AppError(
        'صلاحية إنشاء العملاء (can_add_customers) مغلقة لهذا المندوب، فلا يمكنه إنشاء عميل جديد ميدانياً',
        'REP_CANNOT_ADD_CUSTOMERS',
        403,
      );
    }

    // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the ONE tenant-level
    // rep discount cap (default 5%), read on the pool handle before
    // the transaction opens, next to the rep flags — same hoist
    // reason (a flags/settings read must never run inside the open
    // transaction).
    const discountCapPercent = await getVanRepDiscountCapPercent(this.anyDb, tenantId);

    // INV-VAN-PRICE-LIST-WIRING: the tenant cash-discount % (default 0 = off), read on the
    // pool handle before the transaction opens, next to the rep cap — same hoist reason (a settings
    // read must never run inside the open transaction).
    const cashDiscountPercent = await getCashDiscountPercent(this.anyDb, tenantId);

    // Van critical P1 item 2: the price-list discount cap (the POS
    // threshold settings, default 10%) that judges every applied list
    // line in the loop below, read on the pool handle before the
    // transaction opens — same hoist reason as the rep cap above. A
    // failed settings read falls back to the documented default cap,
    // never to no cap.
    let priceListCap = resolvePriceListDiscountCap(new Map());
    try {
      const capRows = await this.anyDb
        .selectFrom('settings')
        .select(['key', 'value'])
        .where('tenant_id', '=', tenantId)
        .where('key', 'in', [
          'posMaxDiscountThresholdEnabled',
          'posMaxDiscountThresholdType',
          'posMaxDiscountThresholdValue',
        ])
        .execute();
      const capSettings = new Map<string, unknown>();
      for (const row of capRows) {
        let value: unknown = row.value;
        if (typeof value === 'string') {
          try {
            value = JSON.parse(value);
          } catch {
            value = row.value;
          }
        }
        capSettings.set(String(row.key), value);
      }
      priceListCap = resolvePriceListDiscountCap(capSettings);
    } catch {
      priceListCap = resolvePriceListDiscountCap(new Map());
    }

    // INV-VAN-PRICE-LIST-WIRING: the payment terms the price-list
    // engine sees. A wholesale-typed customer keeps the wholesale
    // base even on a credit sale (wholesale beats credit); every
    // other credit/split sale resolves its credit price through the
    // engine's credit branch.
    const enginePaymentTerms: 'cash' | 'credit' = customerType === 'wholesale'
      ? 'cash'
      : (isCreditOrSplit ? 'credit' : 'cash');

    // M18 (INV-REP-VAN-MONEY-AUDIT-ATTRIBUTION): the posting
    // identity and the audit actor are resolved here, on the pool
    // handle BEFORE the transaction starts (P2 pattern — a pool read
    // inside the open transaction deadlocks on PGlite's single
    // connection, and on Postgres it would read outside the trip
    // lock). The posting identity prefers the acting rep's linked
    // login; F20: a rep with no linked login resolves to userId 0
    // (NULL created_by downstream), never the first active user.
    const systemAuth = await this.resolveSystemAuthContext(tenantId, accountId, repId);
    const auditActor = await resolveVanMoneyAuditActor(this.anyDb, tenantId, repId);

    // Owner decision 2026-12-24 (smart discount): the supervisor PIN
    // is back for ONE gate only — a rep discount that exceeds the
    // tenant cap % OR pushes a line's net below its frozen cost.
    // The sale then stops with two options: enter the supervisor
    // code (given by phone) or reduce the discount. Every other PIN
    // removal stands (credit ceiling, bonus, card/wallet, geofence,
    // settlement). A sent PIN is verified ONCE here, on the pool
    // handle before the transaction (same hoist reason as the rep
    // flags: the pin gate records suspicion on the pool, which must
    // never run inside the open sale transaction). Only the discount
    // gates below consume the approval: a wrong/absent PIN blocks
    // exactly there, with the two-options message; a PIN sent with
    // an in-limit sale is verified but unused and changes nothing.
    // The PIN itself is never stored — only the approver is recorded
    // (invoice note + audit) when the approval is actually used.
    let discountOverrideApprover: { name: string; id: number | null; mode: string } | null = null;
    let discountOverrideUsed = false;
    const supervisorPinInput = String(payload.supervisorOverridePin || '').trim();
    if (supervisorPinInput) {
      try {
        const approval = await this.verifySupervisorPin(
          tenantId,
          supervisorPinInput,
          repId,
          undefined,
          accountId,
        );
        if (approval?.approved) {
          discountOverrideApprover = {
            name: String(approval.supervisorName || 'اعتماد المدير'),
            id: approval.supervisorId != null ? Number(approval.supervisorId) : null,
            mode: String(approval.approvalMode || 'pin'),
          };
        }
      } catch {
        // Wrong PIN / self-approval: the pin gate already recorded
        // the suspicion event. The discount gates below refuse with
        // the two-options message; nothing else changes.
        discountOverrideApprover = null;
      }
    }
    // True when a triggered discount gate may pass on the verified
    // supervisor approval (marks it used, so the approver is
    // recorded and the selling-floor check below is satisfied).
    const discountOverrideApproved = (): boolean => {
      if (!discountOverrideApprover) return false;
      discountOverrideUsed = true;
      return true;
    };

    await this.db.transaction().execute(async (trx) => {
      const trxAny = trx as any;
      // INV-VAN-TRIP-LOCKED-STATE-RECHECK: the trip read above runs on
      // an unlocked handle, so a trip settled between it and this
      // transaction would still sell from a closed van. Re-read the
      // governing row under lock FIRST, before any other work, and
      // sell only from the locked row's location/branch.
      const lockedTrip = await trxAny
        .selectFrom('van_sales_trips')
        .select(['id', 'van_location_id', 'status'])
        .where('id', '=', payload.tripId)
        .where('tenant_id', '=', tenantId)
        .where('rep_id', '=', repId)
        .forUpdate()
        .executeTakeFirst();
      if (!lockedTrip || lockedTrip.status !== 'open') {
        throw new AppError('رحلة التوزيع المحددة مغلقة أو غير صالحة', 'INVALID_TRIP', 400);
      }
      // Sell only from the locked row's location/branch, never from the
      // unlocked pre-check snapshot.
      vanLocId = Number(lockedTrip.van_location_id);
      const lockedVanLocRow = await trxAny
        .selectFrom('stock_locations')
        .select(['branch_id'])
        .where('id', '=', vanLocId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      branchId = lockedVanLocRow?.branch_id ? Number(lockedVanLocRow.branch_id) : null;
      await assertBusinessAccountingDate(trx, tenantId, new Date(), true);
      // INV-VAN-OFFLINE-TIMESTAMPS: the closed-period re-check runs
      // against the OFFLINE date too — a backdated sale into a closed
      // period is refused, not silently booked into it.
      if (offlineCreatedAt) await assertBusinessAccountingDate(trx, tenantId, offlineCreatedAt, true);
      // Book digits resolved once on THIS transaction handle (P2 pattern,
      // fail closed on a base-currency/rate mismatch, P0-1/P0-2/P0-3).
      // Every money derivation below rounds once with this helper; the
      // posting boundary re-rounds idempotently from the stored values.
      const bookDigits: MoneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, tenantId));
      toBookMoney = (value: unknown): number => roundMoney(Number(value ?? 0), bookDigits);
      const saleItemRecords: any[] = [];
      // Van critical P1 item 2: per-line selling-floor inputs, in
      // saleItemRecords order, judged after the rep invoice discount
      // is allocated (the POS floor shape). Bonus lines are exempt
      // (their 0 is owned by the bonus-entitlement gate), exactly as
      // POS exempts service lines.
      const floorLineInputs: Array<{
        productId: number;
        productName: string;
        isService: boolean;
        costPrice: number;
        unitMultiplier: number;
        qty: number;
        minSellingPrice: number;
        effectiveAllowedUnitPrice: number;
        // Smart-discount cost floor: the line's frozen cost total
        // and the rep discount already on the line (price-cut delta
        // + explicit line discount), judged again after the invoice
        // discount is allocated.
        costLineTotal: number;
        repLineDiscount: number;
      }> = [];
      // INV-VAN-FEFO-BATCHES: batch allocations per sale item, in the same
      // order as saleItemRecords (one entry per loop iteration).
      const vanBatchAllocations: Array<Array<{ pharmacyBatchId: number; quantity: number }>> = [];
      const vanInventoryBatchAllocations: Array<Array<{ inventoryBatchId: number; quantity: number }>> = [];
      const sortedItems = this.sortItemsByProductId(payload.items);
      const productIds = sortedItems.map((it) => Number(it.productId));
      // INV-OFFER-SELECTION-SHARED-POS-VAN (P7: tenant day): one
      // instant for the whole sale, evaluated in the TENANT zone —
      // the same clock the POS writer uses. Start/end dates and
      // happy-hour/days-of-week windows are applied by the shared
      // selector below, never pre-filtered here in UTC.
      const saleNow = new Date();
      const businessTimezone = await getTenantTimezone(trx, tenantId);
      const offerTodayIso = todayTenantDate(businessTimezone, saleNow);

      const rawOffers = productIds.length > 0 ? await trxAny
        .selectFrom('product_offers')
        .select(['product_id', 'offer_type', 'value', 'min_qty', 'start_date', 'end_date', 'bogo_buy_qty', 'bogo_get_qty', 'bogo_discount_percent', 'happy_hour_start', 'happy_hour_end', 'days_of_week'])
        .where('product_id', 'in', productIds)
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .execute() : [];

      const saleUnitsByProduct = await fetchSaleUnitsByProduct(trxAny, tenantId, productIds);
      // Week-1 feature lock: BOGO offers are inert while vanBogoEnabled
      // is off (default) — a bonus line then refuses like any other
      // free line outside a promotion. Other offer types untouched.
      const bogoEnabled = await isVanFeatureEnabled(trxAny, tenantId, 'bogo');
      const offersByProduct = new Map<number, any[]>();
      for (const off of rawOffers) {
        if (!bogoEnabled && off.offer_type === 'bogo') continue;
        const pId = Number(off.product_id);
        if (!offersByProduct.has(pId)) offersByProduct.set(pId, []);
        offersByProduct.get(pId)!.push(off);
      }

      // Owner decisions 2026-12-23/24: no supervisor PIN in van
      // selling EXCEPT the smart-discount gate (cap % / cost floor,
      // verified before this transaction above). Credit ceiling,
      // bonus, route and price list stay hard blocks; card/wallet
      // need the reference only; geofence warns and logs.

      // INV-VAN-REP-SELF-SETTLE-NO-PIN (user order 2026-12-03): a credit
      // sale to a new (unregistered) customer no longer demands a
      // supervisor PIN — the ad-hoc customer is created and the sale
      // proceeds; control is the admin's post-close review.
      if (isNewCustomer && !resolvedCustomerId) {
        // The rep's own phone can never become the new customer's
        // phone (invented-customer shape) — refused inside the sale
        // transaction, before the customer row exists.
        await assertCustomerPhoneIsNotRepPhone(trxAny, tenantId, repId, payload.customerPhone);
        const initMeta = {
          assigned_rep_id: Number(repId),
          assigned_rep_ids: [Number(repId)],
          created_by_rep_id: Number(repId),
        };
        const [newCust] = await trxAny
          .insertInto('customers')
          .values({
            name: customerName,
            phone: payload.customerPhone || null,
            customer_type: 'cash',
            credit_limit: 0,
            metadata: JSON.stringify(initMeta),
            is_active: true,
            tenant_id: tenantId,
            account_id: accountId,
          })
          .returning(['id', 'name'])
          .execute();
        resolvedCustomerId = Number(newCust.id);
        customerName = newCust.name;
      }

      // INV-VAN-PRICE-LIST-WIRING: the customer's list (assigned, or
      // the tenant default) is resolved ONCE per sale, on the
      // transaction handle just before the item loop — a pool-handle
      // read inside the open transaction would deadlock on PGlite's
      // single connection. Per line only the list-item read runs.
      const priceListContext = await resolvePriceListContext(trxAny, tenantId, resolvedCustomerId);

      const bonusGate = new VanBonusEntitlementGate(toBookMoney);

      for (const item of sortedItems) {
        const pid = Number(item.productId);
        const inputQty = Number(item.qty || 0);
        if (inputQty <= 0) continue;

        const { multiplier, unitName } = resolveVerifiedSaleUnit(pid, saleUnitsByProduct.get(pid) || [], item);
        const isBonus = Boolean((item).isBonus) || (item.unitPrice !== undefined && item.unitPrice !== null && Number(item.unitPrice) === 0);
        const bonusReason = (item).bonusReason || (isBonus ? 'بونص ترويجي / عينة مجانية' : null);
        const baseQty = Number((inputQty * multiplier).toFixed(4));

        // CANONICAL LOCK ORDER: Lock products first!
        const prod = await trxAny
          .selectFrom('products')
          .select([
            'id',
            'name',
            'cost_price',
            'retail_price',
            'wholesale_price',
            'half_wholesale_price',
            'credit_price',
            'consumer_price',
            // Van critical P1 item 2: the selling-floor inputs, read
            // via to_jsonb so a minimal schema without the columns
            // yields null (floor = cost) instead of aborting the sale
            // transaction (the price-lists service pattern).
            sql<string | null>`to_jsonb(products)->>'min_selling_price'`.as('min_selling_price'),
            sql<string | null>`to_jsonb(products)->>'item_type'`.as('item_type'),
          ])
          .where('id', '=', pid)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();

        if (!prod) {
          throw new AppError(`الصنف رقم #${pid} غير موجود في النظام`, 'PRODUCT_NOT_FOUND', 404);
        }

        const activeOffers = offersByProduct.get(pid) || [];

        const isCreditSale = payload.paymentMethod === 'credit' || payload.paymentMethod === 'split';
        // INV-VAN-FIELD-SALE-WHOLESALE-PRICE: a wholesale-typed
        // customer is charged products.wholesale_price on both cash and
        // credit sales; wholesale beats credit_price for such a customer
        // (the type defines the price; credit terms affect payment).
        // INV-VAN-PRICE-LIST-WIRING: a half-wholesale-typed customer
        // is charged half_wholesale_price, falling back to
        // wholesale_price (then retail) when it is NULL — never to
        // zero, never straight to retail while wholesale is set.
        const defaultBasePrice = customerType === 'wholesale' && prod.wholesale_price != null && Number(prod.wholesale_price) > 0
          ? Number(prod.wholesale_price)
          : (customerType === 'half_wholesale'
            ? (prod.half_wholesale_price != null && Number(prod.half_wholesale_price) > 0
              ? Number(prod.half_wholesale_price)
              : (prod.wholesale_price != null && Number(prod.wholesale_price) > 0
                ? Number(prod.wholesale_price)
                : Number(prod.retail_price || 0)))
            : (isCreditSale && prod.credit_price != null && Number(prod.credit_price) > 0
              ? Number(prod.credit_price)
              : Number(prod.retail_price || 0)));

        // INV-VAN-PRICE-LIST-WIRING: the customer's assigned list (or
        // the tenant default), resolved once per sale above, discounts
        // from the tier base. When a list rule applies, the list price
        // replaces the tier base for this line and public offers do
        // NOT stack on it (a negotiated list price is the authority,
        // like the POS wholesale branch which skips offers).
        const listPrice = await resolveListEffectivePrice(
          trxAny,
          tenantId,
          priceListContext,
          pid,
          inputQty * multiplier,
          defaultBasePrice,
          {
            paymentTerms: enginePaymentTerms,
            categoryId: (prod as Record<string, unknown>).category_id != null ? Number((prod as Record<string, unknown>).category_id) : null,
            costPrice: Number(prod.cost_price || 0),
          },
          bookDigits,
        );
        const listApplies = listPrice.appliedRule !== 'none';
        const effectiveBasePrice = listApplies ? listPrice.effectivePrice : defaultBasePrice;

        // Van critical P1 item 2: EVERY applied list line is judged
        // against the discount cap and the selling floor, whoever
        // created the list (own / legacy with no recorded creator /
        // another user) — a legacy 90% or below-cost list used to
        // become the system-authorized price here with no floor check
        // at all. Above the cap or below the floor the sale is
        // refused explicitly (owner decision 2026-12-23: no PIN —
        // the manager fixes the list), before any stock moves. The
        // rep's own discounts stay under the
        // separate P3 combined cap below; the list discount itself is
        // a system price, judged by the price-list cap exactly as in
        // POS. Bonus lines are exempt: their 0 is the bonus, owned
        // by the bonus-entitlement gate.
        const listVerdict =
          listApplies && listPrice.appliedRule !== 'list_no_discount' && !isBonus
            ? evaluateAppliedPriceListLine({
                basePrice: listPrice.basePrice,
                effectivePrice: listPrice.effectivePrice,
                costPrice: Number(prod.cost_price || 0),
                minSellingPrice: Number(prod.min_selling_price || 0),
                capPercent: priceListCap.capPercent,
                fixedCapAmount: priceListCap.fixedCapAmount,
              })
            : null;
        if (listVerdict?.needsManagerPin) {
          throw new AppError(
            `قائمة الأسعار المطبقة على الصنف "${prod.name || pid}" تمنح خصماً (${toBookMoney(listVerdict.discountPercent)}%)${listVerdict.belowFloor ? ' وتسعّر تحت حد البيع الأدنى' : ''} فوق سقف خصم قوائم الأسعار — البيع مقفول لحد ما الإدارة تصلح القائمة`,
            'PRICE_LIST_DISCOUNT_ABOVE_CAP',
            403,
          );
        }

        bonusGate.recordLine(pid, prod.name || `صنف #${pid}`, isBonus, baseQty, effectiveBasePrice * multiplier * inputQty);

        const vanStock = await trxAny
          .selectFrom('product_location_stock')
          .select(['id', 'qty'])
          .where('product_id', '=', pid)
          .where('location_id', '=', vanLocId)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();

        const currentQty = Number(vanStock?.qty || 0);
        if (currentQty < baseQty) {
          throw new AppError(
            `رصيد سيارة التوزيع لا يكفي للصنف "${prod.name || pid}". المتوفر بالسيارة: ${currentQty} قطعة، المطلوب: ${baseQty} قطعة (${inputQty} ${unitName || 'وحدة'})`,
            'INSUFFICIENT_VAN_STOCK',
            400,
          );
        }

        // O27: name, price and cost must come from this tenant's product, never from a foreign row.
        // A van sale leaves the company for good, so unlike a load it DOES reduce global stock.
        await this.moveVanStock(trx, {
          productId: pid,
          delta: -baseQty,
          locationId: vanLocId,
          tenantId,
          accountId,
          userId: null,
          movementType: 'van_sale',
          note: isBonus ? 'صرف بونص ترويجي من سيارة التوزيع' : 'بيع من سيارة التوزيع',
          referenceType: 'van_sales_trip',
          referenceId: Number(trip?.id || 0),
          skipGlobalUpdate: false,
          unitCost: Number(prod.cost_price || 0),
        });

        // INV-VAN-FEFO-BATCHES: deduct the van's batches earliest-expiry-first;
        // fails closed when the van's valid batches cannot cover the sale.
        vanBatchAllocations.push(
          await this.deductVanSalePharmacyBatches(trx, pid, baseQty, { tenantId, accountId }, vanLocId),
        );
        // INV-VAN-GENERIC-FEFO: the generic ledger deducts the same sale
        // when the pharmacy ledger does not own the product.
        vanInventoryBatchAllocations.push(
          await this.deductVanSaleInventoryBatches(trx, pid, baseQty, { tenantId, accountId }, vanLocId),
        );

        // The undiscounted unit price at book digits: the single baseline
        // for offer savings and for the original-price fallback below.
        const baseUnitPrice = toBookMoney(effectiveBasePrice * multiplier);
        let systemAuthorizedPrice = baseUnitPrice;
        let pricingTierType: 'cash' | 'credit' | 'offer' | 'bonus' | 'wholesale' | 'half_wholesale' = isBonus ? 'bonus' : (customerType === 'wholesale' ? 'wholesale' : (customerType === 'half_wholesale' ? 'half_wholesale' : (isCreditSale ? 'credit' : 'cash')));
        let unitOfferSavings = 0;

        if (isBonus) {
          systemAuthorizedPrice = 0;
          pricingTierType = 'bonus';
        } else if (!listApplies) {
          // INV-VAN-PRICE-LIST-WIRING: offers are skipped when a list
          // rule applies to this line (the list price is already the
          // negotiated authority); the offer block below runs only on
          // the tier base.
          // INV-OFFER-SELECTION-SHARED-POS-VAN: the winner is the
          // shared POS selector — lowest adjusted price among offers
          // active at the sale instant, qualified on the SOLD
          // quantity (inputQty), never on base units, never by
          // highest minimum quantity. The per-type price derivation
          // below is unchanged and still computes from the winner.
          const matchingOffer = pickBestApplicableOffer(activeOffers, offerTodayIso, inputQty, baseUnitPrice, saleNow, bookDigits, businessTimezone);

          if (matchingOffer) {
            const offerVal = Number(matchingOffer.value || 0);
            if (matchingOffer.offer_type === 'percent' && offerVal > 0) {
              const discountedBase = Math.max(0, toBookMoney(effectiveBasePrice * (1 - offerVal / 100)));
              systemAuthorizedPrice = toBookMoney(discountedBase * multiplier);
              pricingTierType = 'offer';
              unitOfferSavings = Math.max(0, toBookMoney(baseUnitPrice - systemAuthorizedPrice));
            } else if (matchingOffer.offer_type === 'fixed' && offerVal > 0) {
              const discountedBase = Math.max(0, toBookMoney(effectiveBasePrice - offerVal));
              systemAuthorizedPrice = toBookMoney(discountedBase * multiplier);
              pricingTierType = 'offer';
              unitOfferSavings = Math.max(0, toBookMoney(baseUnitPrice - systemAuthorizedPrice));
            } else if (matchingOffer.offer_type === 'price' && offerVal > 0) {
              systemAuthorizedPrice = toBookMoney(offerVal * multiplier);
              pricingTierType = 'offer';
              unitOfferSavings = Math.max(0, toBookMoney(baseUnitPrice - systemAuthorizedPrice));
            } else if (matchingOffer.offer_type === 'bundle' && offerVal > 0) {
              const minQ = Math.max(1, Number(matchingOffer.min_qty || 1));
              const bundles = Math.floor(inputQty / minQ);
              const rem = inputQty % minQ;
              const bundleTotal = (bundles * offerVal) + (rem * effectiveBasePrice);
              systemAuthorizedPrice = toBookMoney((bundleTotal / inputQty) * multiplier);
              pricingTierType = 'offer';
              unitOfferSavings = Math.max(0, toBookMoney(baseUnitPrice - systemAuthorizedPrice));
            } else if (matchingOffer.offer_type === 'bogo') {
              const buyQ = Math.max(1, Number(matchingOffer.bogo_buy_qty || 1));
              const getQ = Math.max(1, Number(matchingOffer.bogo_get_qty || 1));
              const discPct = Math.min(100, Math.max(0, Number(matchingOffer.bogo_discount_percent ?? (offerVal || 100))));
              const cycle = buyQ + getQ;
              if (inputQty >= cycle) {
                const fullCycles = Math.floor(inputQty / cycle);
                const rem = inputQty % cycle;
                const freeUnits = (fullCycles * getQ) + Math.max(0, rem - buyQ);
                bonusGate.recordFreeInside(pid, prod.name || `صنف #${pid}`, freeUnits, multiplier);
                const discAmt = freeUnits * effectiveBasePrice * (discPct / 100);
                const netTot = Math.max(0, (inputQty * effectiveBasePrice) - discAmt);
                systemAuthorizedPrice = toBookMoney((netTot / inputQty) * multiplier);
                pricingTierType = 'offer';
                unitOfferSavings = Math.max(0, toBookMoney(baseUnitPrice - systemAuthorizedPrice));
              }
            }
          }
        }

        let unitPrice = systemAuthorizedPrice;

        // Security Invariant: Price Integrity Guard against Client Tampering
        if (!isBonus && item.unitPrice != null) {
          // The client price is rounded at book digits (a 3dp client price
          // must survive); the 0.05 band itself stays ABSOLUTE: it is a
          // fraud-policy allowance for human price deviation, not a
          // rounding artifact, so it does not shrink to one minor unit
          // at 3dp (see the invariant note; the return guards share it).
          const clientPrice = toBookMoney(item.unitPrice);
          if (Math.abs(clientPrice - systemAuthorizedPrice) <= 0.05) {
            unitPrice = clientPrice;
          } else if (clientPrice < systemAuthorizedPrice - 0.05) {
            // Price is lower than authorized system price — hard
            // block (the rep never edits price; no PIN override).
            {
              const attemptedDiff = toBookMoney((systemAuthorizedPrice - clientPrice) * inputQty);
              await this.vanFraudRadarService.recordSuspicionEvent({
                tenantId,
                accountId,
                repId,
                tripId: payload.tripId,
                customerId: resolvedCustomerId,
                customerName,
                eventCode: 'VAN_SUSPICION_PRICE_MANIPULATION',
                severity: 'critical',
                titleAr: 'محاولة تلاعب وخفض سعر بيع صنف تحت السعر المعتمد',
                detailsAr: `حاول المندوب بيع الصنف "${prod.name || pid}" بسعر (${clientPrice} ج.م) أقل من السعر المعتمد (${systemAuthorizedPrice} ج.م) بفارق إجمالي (${attemptedDiff} ج.م).`,
                attemptedAmount: attemptedDiff,
              });
              throw new AppError(
                `سعر البيع المحدد للصنف "${prod.name || pid}" (${clientPrice} ج.م) أقل من السعر المعتمد (${systemAuthorizedPrice} ج.م). المندوب ما يعدّلش الأسعار — استخدم الخصم ضمن الحد المسموح`,
                'PRICE_BELOW_AUTHORIZED',
                403,
              );
            }
          } else if (pricingTierType === 'wholesale' || pricingTierType === 'half_wholesale' || pricingTierType === 'credit' || listApplies) {
            // INV-VAN-FIELD-SALE-WHOLESALE-PRICE: the server price is
            // authoritative for the wholesale tier — a higher client
            // price (the old frontend still sends retail) must not
            // override the authorized wholesale price.
            // INV-VAN-PRICE-LIST-WIRING: the same authority extends to
            // the half-wholesale and credit tiers and to any line a
            // list rule priced — a negotiated list price is the price
            // the customer is charged, never the higher retail the
            // client still sends.
            unitPrice = systemAuthorizedPrice;
          } else {
            // INV-VAN-RETAIL-PRICE-OVERCHARGE-BLOCK: server price wins on retail too — a higher client price never overrides it.
            unitPrice = systemAuthorizedPrice;
          }
        }

        // INV-VAN-ZERO-PRICE-SALE-BLOCK: the POS mirror — a non-bonus
        // line whose final unitPrice is 0 or below is refused, never
        // posted. A catalog-derived 0 (every sale tier 0/unset, no
        // client price) used to post a 0-total sale while deducting
        // stock. Bonus lines are exempt: their 0 is the bonus itself,
        // owned by the BOGO entitlement gate above.
        if (!isBonus && unitPrice <= 0) {
          throw new AppError('Sale item price must be greater than zero', 'INVALID_SALE_PRICE', 400);
        }

        // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the explicit
        // per-line discount, enforced against the ONE tenant cap.
        // The rep's discount on a line is the lowered-price delta
        // below the system-authorized price PLUS the explicit line
        // discount — both count, or the 0.05 price-cut band becomes
        // a second, uncapped discount channel. Offers are system
        // discounts, never rep discounts: the cut is measured
        // against the offer-adjusted authorized price. A bonus line
        // has authorized price 0, so its % is skipped (any explicit
        // discount on it fails the gross check below instead).
        const lineDiscount = Math.max(0, toBookMoney(item.lineDiscount || 0));
        const lineGrossAuthorized = toBookMoney(systemAuthorizedPrice * inputQty);
        const lineGrossCharged = toBookMoney(unitPrice * inputQty);
        const priceCutDelta = Math.max(0, toBookMoney((systemAuthorizedPrice - unitPrice) * inputQty));
        if (lineDiscount > lineGrossCharged) {
          throw new AppError(
            `الخصم على الصنف "${prod.name || pid}" (${lineDiscount} ج.م) يتجاوز إجمالي السطر (${lineGrossCharged} ج.م)`,
            'INVALID_LINE_DISCOUNT',
            400,
          );
        }
        if (lineDiscount > 0 && !repFlags.can_give_discount) {
          await this.vanFraudRadarService.recordSuspicionEvent({
            tenantId,
            accountId,
            repId,
            tripId: payload.tripId,
            customerId: resolvedCustomerId,
            customerName,
            eventCode: 'VAN_SUSPICION_UNAUTHORIZED_CASH_DISCOUNT',
            severity: 'high',
            titleAr: 'محاولة منح خصم على سطر بدون صلاحية خصم (can_give_discount مغلقة)',
            detailsAr: `حاول المندوب منح خصم على الصنف "${prod.name || pid}" بقيمة ${lineDiscount} ج.م رغم أن صلاحية منح الخصم (can_give_discount) مغلقة له.`,
            attemptedAmount: lineDiscount,
          });
          throw new AppError(
            'صلاحية منح الخصم (can_give_discount) مغلقة لهذا المندوب، فلا يمكنه منح خصم على سطور البيع الميداني',
            'REP_DISCOUNT_NOT_ALLOWED',
            403,
          );
        }
        // The percent is rounded at book digits before the
        // comparison: raw IEEE754 division makes an exact 5% read
        // 5.000000000000001, which would wrongly refuse a
        // sale sitting exactly on the cap.
        const lineDiscountPercent = toBookMoney(lineGrossAuthorized > 0
          ? ((priceCutDelta + lineDiscount) / lineGrossAuthorized) * 100
          : 0);
        if (lineDiscountPercent > discountCapPercent && !discountOverrideApproved()) {
          await this.vanFraudRadarService.recordSuspicionEvent({
            tenantId,
            accountId,
            repId,
            tripId: payload.tripId,
            customerId: resolvedCustomerId,
            customerName,
            eventCode: 'VAN_SUSPICION_DISCOUNT_ABOVE_LIMIT',
            severity: 'high',
            titleAr: 'محاولة خصم على سطر فوق سقف خصم المناديب',
            detailsAr: `حاول المندوب منح خصم على الصنف "${prod.name || pid}" بقيمة ${toBookMoney(priceCutDelta + lineDiscount)} ج.م (${lineDiscountPercent}%) متجاوزاً سقف خصم المناديب (${discountCapPercent}%) بدون كود مشرف صحيح.`,
            attemptedAmount: toBookMoney(priceCutDelta + lineDiscount),
          });
          throw new AppError(
            `الخصم على الصنف "${prod.name || pid}" (${lineDiscountPercent}%) عدى الحد المسموح للمندوب (${discountCapPercent}%). يا تدخّل كود المشرف (تاخده منه بالتليفون) يا تقلّل الخصم لحد الحد المسموح عشان الفاتورة تعدي`,
            'LINE_DISCOUNT_ABOVE_LIMIT',
            403,
          );
        }
        // Smart-discount cost floor (owner decision 2026-12-24): a
        // rep discount may not push the line's net below the item's
        // frozen cost (products.cost_price x multiplier — the same
        // cost frozen onto the sale line below) without the
        // supervisor code. A thin-margin item (sugar: 2% margin)
        // therefore stops at a 3% discount even inside the cap, and
        // a deliberate clearance below cost goes through the PIN.
        // The rep-facing message never reveals cost or margin. A
        // system price already below cost with NO rep discount is
        // management's pricing and is not judged here.
        const costLineTotal = toBookMoney(Number(prod.cost_price || 0) * multiplier * inputQty);
        const repLineDiscount = toBookMoney(priceCutDelta + lineDiscount);
        const netLineAfterRepDiscount = toBookMoney(lineGrossCharged - lineDiscount);
        if (
          !isBonus &&
          repLineDiscount > 0 &&
          costLineTotal > 0 &&
          netLineAfterRepDiscount + 0.001 < costLineTotal &&
          !discountOverrideApproved()
        ) {
          await this.vanFraudRadarService.recordSuspicionEvent({
            tenantId,
            accountId,
            repId,
            tripId: payload.tripId,
            customerId: resolvedCustomerId,
            customerName,
            eventCode: 'VAN_SUSPICION_DISCOUNT_ABOVE_LIMIT',
            severity: 'high',
            titleAr: 'محاولة خصم ينزّل بصافي سطر تحت تكلفته',
            detailsAr: `حاول المندوب منح خصم على الصنف "${prod.name || pid}" بقيمة ${repLineDiscount} ج.م ينزّل بصافي السطر تحت تكلفته المجمدة بدون كود مشرف صحيح.`,
            attemptedAmount: repLineDiscount,
          });
          throw new AppError(
            `الخصم على الصنف "${prod.name || pid}" عدى الحد المسموح للصنف ده. يا تدخّل كود المشرف (تاخده منه بالتليفون) يا تقلّل الخصم عشان الفاتورة تعدي`,
            'DISCOUNT_ABOVE_ITEM_LIMIT',
            403,
          );
        }
        repLineDiscountTotal = toBookMoney(repLineDiscountTotal + priceCutDelta + lineDiscount);
        capBaseTotal = toBookMoney(capBaseTotal + lineGrossAuthorized);

        const originalPrice = (item).originalPrice
          ? toBookMoney((item).originalPrice)
          : (isBonus ? baseUnitPrice : Math.max(unitPrice, baseUnitPrice));
        const lineTotal = toBookMoney(unitPrice * inputQty - lineDiscount);
        const lineSubtotal = toBookMoney(originalPrice * inputQty);
        totalSale += lineTotal;
        subtotalSale += lineSubtotal;

        floorLineInputs.push({
          productId: pid,
          productName: prod.name || `صنف #${pid}`,
          isService: isBonus || prod.item_type === 'service',
          costPrice: Number(prod.cost_price || 0) * multiplier,
          unitMultiplier: multiplier,
          qty: inputQty,
          minSellingPrice: Number(prod.min_selling_price || 0),
          // A list line above the cap never lowers the floor:
          // its approved-terms price falls back to the tier base
          // (offers do not stack on a list line), exactly as POS.
          // Every other system price (tier / offer / in-cap list)
          // remains approved terms, also exactly as POS.
          effectiveAllowedUnitPrice: listVerdict?.needsManagerPin
            ? toBookMoney(defaultBasePrice * multiplier)
            : systemAuthorizedPrice,
          costLineTotal,
          repLineDiscount,
        });
        saleItemRecords.push({
          product_id: pid,
          product_name: prod.name || `صنف #${pid}`,
          qty: inputQty,
          unit_price: unitPrice,
          line_total: lineTotal,
          line_discount: lineDiscount,
          cost_price: Number(prod.cost_price || 0) * multiplier,
          consumer_price: prod.consumer_price != null && Number(prod.consumer_price) > 0 ? Number(prod.consumer_price) * multiplier : null,
          pricing_tier_type: pricingTierType,
          unit_offer_savings: unitOfferSavings,
          unit_name: unitName,
          unit_multiplier: multiplier,
          is_bonus: isBonus,
          bonus_reason: bonusReason,
        });
      }

      await bonusGate.assertEntitlement({
        offersByProduct,
        offerTodayIso,
        saleNow,
        businessTimezone,
        recordSuspicionEvent: (params) => this.vanFraudRadarService.recordSuspicionEvent(params),
        tenantId,
        accountId,
        repId,
        tripId: payload.tripId,
        customerId: resolvedCustomerId,
        customerName,
      });

      if (subtotalSale < totalSale) subtotalSale = totalSale;
      discountSale = toBookMoney(Math.max(0, subtotalSale - totalSale));

      const createdByUserId = systemAuth.userId > 0 ? systemAuth.userId : null;

      const isCash = payload.paymentMethod === 'cash';
      const isCard = payload.paymentMethod === 'card';
      const isCredit = payload.paymentMethod === 'credit';
      const isSplit = payload.paymentMethod === 'split';
      const isInstapay = payload.paymentMethod === 'instapay' || payload.paymentMethod === 'vodafone_cash';

      cashPaid = 0;
      creditOwed = 0;

      // Wave 2 #13: apply rep-entered invoice discount (cashDiscountAmount)
      // across ALL payment methods (cash, credit, split, card, instapay) under
      // the exact same can_give_invoice_discount + combined cap gate so invoice
      // discounts are never silently dropped on credit or split sales. The
      // tenant system cashDiscountPercent remains cash-only below.
      const invoiceCashDiscount = Math.max(0, toBookMoney(payload.cashDiscountAmount || 0));
      let appliedInvoiceDiscount = 0;
      if (invoiceCashDiscount > 0) {
        if (!repFlags.can_give_invoice_discount) {
          await this.vanFraudRadarService.recordSuspicionEvent({
            tenantId,
            accountId,
            repId,
            tripId: payload.tripId,
            customerId: resolvedCustomerId,
            customerName,
            eventCode: 'VAN_SUSPICION_UNAUTHORIZED_CASH_DISCOUNT',
            severity: 'high',
            titleAr: 'محاولة منح خصم نقدي على الفاتورة بدون صلاحية خصم الفاتورة (can_give_invoice_discount مغلقة)',
            detailsAr: `حاول المندوب منح خصم بقيمة ${invoiceCashDiscount} ج.م على بيع ميداني رغم أن صلاحية خصم الفاتورة (can_give_invoice_discount) مغلقة له (خصم السطور فقط).`,
            attemptedAmount: invoiceCashDiscount,
          });
          throw new AppError(
            'صلاحية الخصم على الفاتورة (can_give_invoice_discount) مغلقة لهذا المندوب (خصم السطور فقط)، فلا يمكنه منح خصم نقدي على الفاتورة',
            'REP_DISCOUNT_NOT_ALLOWED',
            403,
          );
        }
        const combinedDiscount = toBookMoney(repLineDiscountTotal + invoiceCashDiscount);
        const combinedDiscountPercent = toBookMoney(capBaseTotal > 0 ? (combinedDiscount / capBaseTotal) * 100 : 0);
        if (combinedDiscountPercent > discountCapPercent && !discountOverrideApproved()) {
          await this.vanFraudRadarService.recordSuspicionEvent({
            tenantId,
            accountId,
            repId,
            tripId: payload.tripId,
            customerId: resolvedCustomerId,
            customerName,
            eventCode: 'VAN_SUSPICION_DISCOUNT_ABOVE_LIMIT',
            severity: 'high',
            titleAr: 'محاولة خصم إجمالي فوق سقف خصم المناديب',
            detailsAr: `حاول المندوب منح خصم إجمالي بقيمة ${combinedDiscount} ج.م (${combinedDiscountPercent}%) — خصم السطور ${repLineDiscountTotal} ج.م + خصم فاتورة ${invoiceCashDiscount} ج.م — متجاوزاً سقف خصم المناديب (${discountCapPercent}%) بدون كود مشرف صحيح.`,
            attemptedAmount: combinedDiscount,
          });
          throw new AppError(
            `الخصم الإجمالي على الفاتورة (${combinedDiscountPercent}%) عدى الحد المسموح للمندوب (${discountCapPercent}%). يا تدخّل كود المشرف (تاخده منه بالتليفون) يا تقلّل الخصم لحد الحد المسموح عشان الفاتورة تعدي`,
            'DISCOUNT_ABOVE_LIMIT',
            403,
          );
        }
        if (invoiceCashDiscount < totalSale) {
          appliedInvoiceDiscount = invoiceCashDiscount;
          totalSale = toBookMoney(totalSale - invoiceCashDiscount);
          discountSale = toBookMoney(discountSale + invoiceCashDiscount);
        }
      }

      // Smart-discount cost floor, invoice stage: the allocated
      // share of the rep invoice discount can push a line's net
      // below its frozen cost even when every line discount alone
      // stayed above it (sugar at 2% margin + 3% invoice discount,
      // inside the cap). Same two options, same cost-hiding message.
      const floorAllocations =
        appliedInvoiceDiscount > 0
          ? allocateVanSaleLinePricing({
              lines: saleItemRecords.map((it) => ({
                lineTotal: Number(it.line_total || 0),
                qty: Number(it.qty || 0),
              })),
              invoiceDiscount: appliedInvoiceDiscount,
              invoiceTax: 0,
              pricesIncludeTax: false,
              digits: bookDigits,
            })
          : null;
      if (floorAllocations) {
        for (let index = 0; index < floorLineInputs.length; index++) {
          const line = floorLineInputs[index];
          const allocatedShare = toBookMoney(
            Number(saleItemRecords[index].line_total || 0) - floorAllocations[index].netLineTotal,
          );
          if (
            !line.isService &&
            line.repLineDiscount + allocatedShare > 0 &&
            line.costLineTotal > 0 &&
            floorAllocations[index].netLineTotal + 0.001 < line.costLineTotal &&
            !discountOverrideApproved()
          ) {
            await this.vanFraudRadarService.recordSuspicionEvent({
              tenantId,
              accountId,
              repId,
              tripId: payload.tripId,
              customerId: resolvedCustomerId,
              customerName,
              eventCode: 'VAN_SUSPICION_DISCOUNT_ABOVE_LIMIT',
              severity: 'high',
              titleAr: 'محاولة خصم فاتورة ينزّل بصافي سطر تحت تكلفته',
              detailsAr: `حاول المندوب منح خصم فاتورة بقيمة ${appliedInvoiceDiscount} ج.م ينزّل بصافي سطر الصنف "${line.productName}" تحت تكلفته المجمدة بدون كود مشرف صحيح.`,
              attemptedAmount: appliedInvoiceDiscount,
            });
            throw new AppError(
              `الخصم على الصنف "${line.productName}" عدى الحد المسموح للصنف ده. يا تدخّل كود المشرف (تاخده منه بالتليفون) يا تقلّل الخصم عشان الفاتورة تعدي`,
              'DISCOUNT_ABOVE_ITEM_LIMIT',
              403,
            );
          }
        }
      }

      // Van critical P1 item 2: the selling-floor check the van path
      // never had, in the exact POS shape (findBelowFloorSaleItems):
      // each line's net total — after its line discount and its
      // allocated share of the rep invoice discount — against
      // min(max(cost, min_selling x multiplier), approved-terms
      // price) x qty. The SYSTEM cash discount below is excluded,
      // exactly as POS applies it after its floor check. Below the
      // floor the sale is refused explicitly and the transaction
      // rolls back (stock included) — UNLESS the supervisor PIN
      // approval was actually used at a smart-discount gate above:
      // the floor is min(standard, approved-terms price), so a
      // below-floor net is always caused by the rep discount the
      // supervisor just approved (clearance below cost included),
      // and double-blocking it would make the PIN approval useless.
      // A verified-but-unused PIN (in-limit discount) does not
      // satisfy the floor.
      if (floorLineInputs.length > 0 && !discountOverrideUsed) {
        const belowFloorIds = findBelowFloorSaleItems(
          floorLineInputs.map((line, index) => ({
            ...line,
            netLineTotal: floorAllocations
              ? floorAllocations[index].netLineTotal
              : Number(saleItemRecords[index].line_total || 0),
          })),
        );
        if (belowFloorIds.length > 0) {
          const names = floorLineInputs
            .filter((line) => belowFloorIds.includes(line.productId))
            .map((line) => `"${line.productName}"`)
            .join('، ');
          throw new AppError(
            `سعر بيع الصنف ${names} بعد الخصومات تحت حد البيع الأدنى (التكلفة أو أقل سعر بيع) — البيع تحت الحد مقفول، قلّل الخصم`,
            'VAN_SALE_BELOW_FLOOR',
            403,
          );
        }
      }

      if (isCash) {
        // INV-VAN-PRICE-LIST-WIRING: the SYSTEM cash discount — computed
        // server-side from the tenant cashDiscountPercent setting, applied
        // AFTER the rep-cap combined check above, on the net total (the
        // same subtotal − discount base the tax block below uses).
        // It never travels through cashDiscountAmount (the rep-entered,
        // cap-gated channel): a rep already at the 5% cap still posts
        // with a 10% cash discount, and no supervisor PIN is required
        // for it. Immediate cash payment only — this branch is the
        // only place it exists (credit/card/split never see it).
        if (cashDiscountPercent > 0 && totalSale > 0) {
          const computed = toBookMoney(totalSale * (cashDiscountPercent / 100));
          if (computed > 0 && computed < totalSale) {
            systemCashDiscountAmount = computed;
            totalSale = toBookMoney(totalSale - systemCashDiscountAmount);
            discountSale = toBookMoney(discountSale + systemCashDiscountAmount);
          }
        }
      }

      // INV-VAN-TAX-CASH-PAID-TOTAL: tenant tax is resolved BEFORE
      // the payment split, on the final net base (subtotal minus
      // every discount above, system cash discount included), so
      // totalSale below is the FINAL amount the customer pays or
      // owes in both tax modes — exclusive adds tax on top,
      // inclusive strips it from the shelf price and the total is
      // unchanged. The old order gated the cash declaration
      // against the pre-tax due and then topped cashPaid up to
      // the tax-inclusive total, inventing custody cash the rep
      // never collected: on a tax-enabled tenant settlement
      // expected the tax on top of the amount actually paid and
      // charged the rep a phantom shortage of exactly the tax.
      // Expected cash is now the total actually paid, by
      // construction, and the credit-limit and card-evidence
      // gates below also run on the final total instead of the
      // pre-tax amount.
      const taxSettingRows = await trxAny
        .selectFrom('settings')
        .select(['key', 'value'])
        .where('tenant_id', '=', tenantId)
        .where('key', 'in', ['taxRate', 'tax_rate', 'taxMode'])
        .execute();
      let configuredTaxRate: unknown;
      let vanPricesIncludeTax = false;
      for (const row of taxSettingRows) {
        const rawValue = (row).value;
        let parsedValue: unknown = rawValue;
        try {
          parsedValue = typeof rawValue === 'string' ? JSON.parse(rawValue) : rawValue;
        } catch {
          parsedValue = rawValue;
        }
        if ((row).key === 'taxMode') {
          vanPricesIncludeTax = parsedValue === 'inclusive' || parsedValue === true;
          continue;
        }
        if ((row).key === 'taxRate') {
          configuredTaxRate = parsedValue;
          continue;
        }
        if (configuredTaxRate === undefined) configuredTaxRate = parsedValue;
      }
      const vanTaxRate = resolveSaleTaxRate(configuredTaxRate, configuredTaxRate);
      const vanTotals = computeInvoiceTotals(subtotalSale, discountSale, vanTaxRate, vanPricesIncludeTax, 0, 0, 0, bookDigits);
      const vanTaxAmount = toBookMoney(vanTotals.taxAmount);
      totalSale = toBookMoney(vanTotals.total);

      if (isCash) {
        // The rep's paidAmount declaration is cross-checked here,
        // in the sale transaction, against the final tax-inclusive
        // total — never trusted, never ignored, and never topped
        // up afterwards. A missing declaration, a negative one,
        // and any under- or over-payment beyond the codebase's
        // 0.05 money-equality band are refused with 400, so a
        // direct-API or offline-synced call cannot book a
        // fully-paid cash sale for cash that was not collected.
        const declaredCash = payload.paidAmount;
        if (declaredCash == null || !Number.isFinite(Number(declaredCash))) {
          throw new AppError(
            'البيع النقدي الميداني يتطلب إدخال المبلغ النقدي المستلم (paidAmount)',
            'VAN_CASH_PAID_AMOUNT_REQUIRED',
            400,
          );
        }
        const declaredCashBook = toBookMoney(declaredCash);
        if (declaredCashBook < 0) {
          throw new AppError(
            'المبلغ النقدي المستلم في البيع الميداني لا يمكن أن يكون سالباً',
            'VAN_CASH_PAID_AMOUNT_NEGATIVE',
            400,
          );
        }
        if (Math.abs(declaredCashBook - totalSale) > 0.05) {
          throw new AppError(
            `المبلغ النقدي المستلم (${declaredCashBook} ج.م) لا يساوي إجمالي البيع النقدي (${totalSale} ج.م)`,
            'VAN_CASH_PAID_AMOUNT_MISMATCH',
            400,
          );
        }
        cashPaid = totalSale;
        creditOwed = 0;
      } else if (isCredit) {
        cashPaid = 0;
        creditOwed = totalSale;
      } else if (isCard || isInstapay) {
        cashPaid = 0;
        creditOwed = 0;
      } else if (isSplit) {
        // INV-VAN-CASH-PAID-AMOUNT: a negative split declaration used
        // to be silently clamped to 0 below (full credit), so cash
        // actually collected could be hidden from the books. A
        // negative declaration is refused outright; a missing or zero
        // split declaration keeps the previous behaviour (full
        // credit) and is not re-decided here.
        if (payload.paidAmount != null && Number(payload.paidAmount) < 0) {
          throw new AppError(
            'المبلغ النقدي في البيع المجزأ لا يمكن أن يكون سالباً',
            'VAN_SPLIT_PAID_AMOUNT_NEGATIVE',
            400,
          );
        }
        const rawPaid = Number(payload.paidAmount || 0);
        cashPaid = Math.max(0, Math.min(totalSale, toBookMoney(rawPaid)));
        creditOwed = Math.max(0, toBookMoney(totalSale - cashPaid));
      }

      // Enforce customer credit limit and credit block in the field
      const isCreditOverridden = false;
      const creditOverrideUserId: number | null = null;
      let creditOverrideReason: string | null = null;

      // Owner decision 2026-12-24: transfer reference is OPTIONAL
      // for card/InstaPay/wallet sales — typed reference is stored
      // as evidence, missing reference never blocks the sale.
      if ((isCard || isInstapay) && totalSale > 0) {
        const cardCheck = evaluateFieldCardPayment({
          totalSaleAmount: totalSale,
          referenceReason: payload.transferReference || payload.notes,
        });
        if (cardCheck.approvedReference) {
          creditOverrideReason = `دفع شبكة/تحويل بنكي برقم مرجع: ${cardCheck.approvedReference}`;
        }
      }

      // Owner decision 2026-12-24: cross-rep customer sale alert —
      // management sees rep X sold to rep Y's customer; sale posts.
      if (crossRepServingIds.length > 0 && resolvedCustomerId) {
        await this.vanFraudRadarService.recordSuspicionEvent({
          tenantId,
          accountId,
          repId,
          tripId: payload.tripId,
          customerId: resolvedCustomerId,
          customerName,
          eventCode: 'VAN_SUSPICION_CROSS_REP_SALE',
          severity: 'medium',
          titleAr: 'بيع لعميل يتبع مندوباً آخر',
          detailsAr: `باع المندوب للعميل "${customerName}" المسجل على خط مندوب آخر (${crossRepServingIds.join(', ')}) بقيمة ${totalSale} ج.م. البيع تم ولم يُمنع.`,
          amountInvolved: totalSale,
          metadata: { servingRepIds: crossRepServingIds },
        });
      }

      if ((isCredit || isSplit) && creditOwed > 0 && resolvedCustomerId) {
        // Credit sale is allowed with no PIN (wholesale norm). The
        // credit-limit engine below still governs: a blocked
        // customer, overdue invoices, or a limit overrun BLOCK the
        // credit portion (owner decision 2026-12-23 — contact the
        // company / collect first; cash still possible).
        const custRecord = await trxAny
          .selectFrom('customers')
          .select(['id', 'name', 'balance', 'credit_limit', 'is_credit_blocked', 'credit_block_reason', 'customer_type', 'metadata', sql<string | null>`to_jsonb(customers)->>'credit_unlimited'`.as('credit_unlimited')])
          .where('id', '=', resolvedCustomerId)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();

        if (custRecord) {
          let custMeta: any = {};
          if (typeof custRecord.metadata === 'string') {
            try { custMeta = JSON.parse(custRecord.metadata); } catch { custMeta = {}; }
          } else if (custRecord.metadata && typeof custRecord.metadata === 'object') {
            custMeta = custRecord.metadata;
          }
          const isFieldCreatedCustomer = Boolean(custMeta?.created_by_rep_id) || isNewCustomer;

          // Owner decision 2026-12-23: geofence is warn-and-log,
          // never a block and never a PIN. Emad's customers have no
          // known locations yet; when a location IS known and the
          // rep is far from it, the sale proceeds and the distance
          // is recorded for the owner's review. No known location =
          // no warning at all. GPS customer-location learning is a
          // separate package.
          const custCoords = extractCoordinatesFromCustomerLocation({
            metadata: custMeta,
            locationUrl: (custRecord).location_url || custMeta?.location_url || custMeta?.locationUrl,
          });

          if (custCoords && isValidCoordinatePair(custCoords.lat, custCoords.lng)) {
            const repLat = payload.deliveryGpsLat != null ? Number(payload.deliveryGpsLat) : null;
            const repLng = payload.deliveryGpsLng != null ? Number(payload.deliveryGpsLng) : null;

            const geo = evaluateGeofenceCompliance({
              repLat,
              repLng,
              customerLat: custCoords.lat,
              customerLng: custCoords.lng,
              maxAllowedMeters: 200,
            });

            if (geo.status === 'outside_geofence' || geo.isCompliant === false) {
              await this.vanFraudRadarService.recordSuspicionEvent({
                tenantId,
                accountId,
                repId,
                tripId: payload.tripId,
                customerId: resolvedCustomerId,
                customerName: custRecord.name || customerName,
                eventCode: 'VAN_SUSPICION_GEOFENCE_VIOLATION',
                severity: 'medium',
                titleAr: 'بيع آجل خارج النطاق الجغرافي لدكان العميل (تحذير مسجل، البيع تم)',
                detailsAr: `أصدر المندوب فاتورة بيع آجل بقيمة ${creditOwed} ج.م للعميل "${custRecord.name || customerName}" وهو يبعد مسافة (${geo.distanceMeters} متر) عن موقع المحل (المسموح ${geo.maxAllowedMeters}م). البيع تم والمسافة مسجلة لمراجعة الإدارة.`,
                attemptedAmount: creditOwed,
                metadata: {
                  distanceMeters: geo.distanceMeters,
                  maxAllowedMeters: geo.maxAllowedMeters,
                  repLat,
                  repLng,
                  customerLat: custCoords.lat,
                  customerLng: custCoords.lng,
                },
              });
            }
          }

          // Financial Governance: overdue from the shared
          // sale_credit-ledger FIFO helper (Van Package 4 slice B,
          // P1-09) — split-sale debt ages, partial collections and
          // returns relieve the oldest debt first, credit_days is
          // clamped 0..365, and the statement shows the same numbers.
          const overdue = await loadCustomerOverdueFromLedger(
            trxAny,
            tenantId,
            resolvedCustomerId,
            custMeta?.credit_days ?? custMeta?.credit_terms_days,
          );
          const hasOverdueInvoices = overdue.hasOverdueInvoices;
          const oldestOverdueDays = overdue.oldestOverdueDays;
          const overdueAmount = toBookMoney(overdue.totalOverdueAmount);

          const creditCheck = evaluateCreditLimitCheck({
            moneyDigits: bookDigits,
            customerId: resolvedCustomerId,
            customerName: custRecord.name || customerName,
            currentBalance: Number(custRecord.balance || 0),
            creditLimit: Number(custRecord.credit_limit || 0), creditUnlimited: custRecord.credit_unlimited == null ? null : custRecord.credit_unlimited === 'true' || custRecord.credit_unlimited === true,
            isCreditBlocked: Boolean(custRecord.is_credit_blocked),
            creditBlockReason: custRecord.credit_block_reason,
            customerType: custRecord.customer_type,
            isFieldCreatedCustomer,
            requestedCreditAmount: creditOwed,
            hasOverdueInvoices,
            oldestOverdueDays,
            overdueAmount,
          });

          if (!creditCheck.allowed) {
            await this.vanFraudRadarService.recordSuspicionEvent({
              tenantId,
              accountId,
              repId,
              tripId: payload.tripId,
              customerId: resolvedCustomerId,
              customerName: custRecord.name || customerName,
              eventCode: 'VAN_SUSPICION_CREDIT_BYPASS',
              severity: 'high',
              titleAr: 'محاولة كسر سقف الائتمان أو البيع الآجل لعميل محظور',
              detailsAr: creditCheck.errorMessageAr || `حاول المندوب بيع آجل بقيمة ${creditOwed} ج.م للعميل "${custRecord.name || customerName}" بالمخالفة لضوابط الائتمان.`,
              attemptedAmount: creditOwed,
            });
            throw new AppError(
              creditCheck.errorMessageAr || 'تم رفض العملية لتجاوز سقف الائتمان للعميل',
              creditCheck.reasonCode || 'CREDIT_LIMIT_REJECTED',
              422,
            );
          }

          // H9 (D4): can_sell_over_credit_limit is the manager's
          // per-rep allowance for selling over the customer's credit
          // limit. With no PIN override in van selling (2026-12-23)
          // the engine already refuses an overrun, so this branch
          // only fires if the engine ever allows one again — the
          // flag stays the binding control either way.
          if (creditCheck.allowed && Number(creditCheck.exceededAmount || 0) > 0) {
            if (!repFlags.can_sell_over_credit_limit) {
              await this.vanFraudRadarService.recordSuspicionEvent({
                tenantId,
                accountId,
                repId,
                tripId: payload.tripId,
                customerId: resolvedCustomerId,
                customerName: custRecord.name || customerName,
                eventCode: 'VAN_SUSPICION_CREDIT_LIMIT_FLAG',
                severity: 'high',
                titleAr: 'محاولة بيع فوق سقف الائتمان بدون صلاحية تجاوز السقف',
                detailsAr: `حاول المندوب بيع آجل بقيمة ${creditOwed} ج.م للعميل "${custRecord.name || customerName}" متجاوزاً سقف الائتمان بمقدار ${Number(creditCheck.exceededAmount || 0)} ج.م رغم أن صلاحية البيع فوق السقف (can_sell_over_credit_limit) مغلقة له.`,
                attemptedAmount: creditOwed,
              });
              throw new AppError(
                'صلاحية البيع فوق سقف الائتمان (can_sell_over_credit_limit) مغلقة لهذا المندوب، فلا يمكنه البيع فوق سقف ائتمان العميل — ارجع للشركة',
                'REP_CANNOT_SELL_OVER_CREDIT_LIMIT',
                403,
              );
            }
          }

        }
      }

      // INV-RETURN-LEGACY-RECONCILIATION-SETTLEMENT: price the lines
      // net at creation, with exactly the return backfill's inputs
      // (sales.discount / sales.tax_amount), so a van line is never
      // "legacy priced" and a second return never hits the
      // reconciliation wall for want of net pricing. An empty sale
      // has no lines to price and keeps its previous behaviour.
      const vanLineAllocations = saleItemRecords.length > 0
        ? allocateVanSaleLinePricing({
          lines: saleItemRecords.map((it) => ({ lineTotal: Number(it.line_total || 0), qty: Number(it.qty || 0) })),
          invoiceDiscount: discountSale,
          invoiceTax: vanTaxAmount,
          pricesIncludeTax: vanPricesIncludeTax,
          digits: bookDigits,
        })
        : [];

      const tempDocNo = `TMP-VAN-${Date.now()}`;
      const insertedSale = await trxAny
        .insertInto('sales')
        .values({
          doc_no: tempDocNo,
          total: totalSale,
          subtotal: subtotalSale,
          discount: discountSale,
          // INV-VAN-PRICE-LIST-WIRING: the system cash discount for
          // this sale, recorded distinctly from the rep-entered
          // invoice discount so the invoice shows them separately.
          system_cash_discount_amount: systemCashDiscountAmount,
          tax_rate: vanTaxRate,
          tax_amount: vanTaxAmount,
          // Cash/Credit collected in the field sits with the rep (or customer receivable) until settleTrip, whereas
          // Card/Bank/InstaPay settle to Bank via sale_payments but stay 'pending_review' until matched (0383).
          paid_amount: (isCard || isInstapay) ? totalSale : 0,
          store_credit_used: 0,
          prices_include_tax: vanPricesIncludeTax,
          status: 'posted',
          payment_type: payload.paymentMethod,
          payment_channel: isCash ? 'cash' : (isCard ? 'card' : (isInstapay ? (payload.paymentMethod === 'vodafone_cash' ? 'vodafone_cash' : 'bank_transfer') : (isCredit ? 'credit' : 'mixed'))),
          collection_status: isCash ? 'prepaid_by_rep' : ((isCard || isInstapay) ? 'settled_to_bank' : (isSplit && cashPaid > 0 ? 'prepaid_by_rep' : null)), ...((isCard || isInstapay) && totalSale > 0 ? { transfer_review_status: 'pending_review' } : {}),
          customer_id: resolvedCustomerId,
          branch_id: branchId,
          location_id: vanLocId,
          created_by: createdByUserId,
          delivery_rep_id: repId,
          van_trip_id: payload.tripId,
          sale_origin: 'van_sale',
          is_credit_overridden: isCreditOverridden,
          credit_override_by_user_id: creditOverrideUserId,
          credit_override_reason: creditOverrideReason,
          transfer_reference: payload.transferReference || null,
          transfer_receipt_url: payload.transferReceiptUrl || null,
          recipient_name: payload.recipientName || null,
          recipient_phone: payload.recipientPhone || null,
          recipient_role: payload.recipientRole || null,
          recipient_signature: payload.recipientSignature || null,
          // INV-VAN-TX-TAG-NEVER-DISPLAYED: clientTxId lives in
          // its column below; never in the user-visible note.
          // Smart-discount: a used supervisor approval is recorded
          // on the invoice note with the approver (name, and id in
          // account mode) — never the PIN, never the cost.
          note: [
            payload.notes || `فاتورة بيع ميداني من سيارة المندوب`,
            discountOverrideUsed && discountOverrideApprover
              ? `خصم فوق الحد المسموح معتمد من المشرف: ${discountOverrideApprover.name}${discountOverrideApprover.id ? ` (#${discountOverrideApprover.id})` : ''}`
              : '',
          ]
            .filter(Boolean)
            .join(' — '),
          // INV-VAN-OFFLINE-PAYLOAD-PARITY: persist the offline
          // identity in its own column inside this same sale
          // transaction (unique per tenant, migration
          // 2040000000361). Spread only when sent, so a keyless
          // sale insert
          // is unchanged.
          ...(payload.clientTxId ? { client_tx_id: payload.clientTxId } : {}),
          delivery_gps_lat: payload.deliveryGpsLat != null ? Number(payload.deliveryGpsLat) : null,
          delivery_gps_lng: payload.deliveryGpsLng != null ? Number(payload.deliveryGpsLng) : null,
          // INV-VAN-OFFLINE-TIMESTAMPS: an offline sale keeps its
          // original instant as created_at and carries the server
          // receipt instant as received_at (POS pattern, verbatim).
          // Online: the spread is empty and the column defaults apply.
          ...offlineSaleTimestamps(offlineCreatedAt),
          gps_missing_reason: payload.gpsMissingReason || null,
          delivery_proof_photo: payload.deliveryProofPhoto || null,
          packaging_breakdown: payload.packagingBreakdown ? JSON.stringify(payload.packagingBreakdown) : null,
          tenant_id: tenantId,
          account_id: accountId,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();

      createdSaleId = Number(insertedSale.id);
      docNo = await this.generateDailySequenceNumber(trxAny, 'sales', 'doc_no', 'VAN', tenantId);

      await trxAny
        .updateTable('sales')
        .set({ doc_no: docNo })
        .where('id', '=', createdSaleId)
        .where('tenant_id', '=', tenantId)
        .execute();

      if (resolvedCustomerId) {
        await trxAny
          .insertInto('van_field_visits')
          .values({
            tenant_id: tenantId,
            account_id: accountId,
            trip_id: payload.tripId,
            rep_id: repId,
            customer_id: resolvedCustomerId,
            visit_type: 'positive',
            sale_id: createdSaleId,
            gps_lat: payload.deliveryGpsLat != null ? Number(payload.deliveryGpsLat) : null,
            gps_lng: payload.deliveryGpsLng != null ? Number(payload.deliveryGpsLng) : null,
            notes: payload.notes || null,
            visited_at: sql`NOW()`,
            created_at: sql`NOW()`,
          })
          .execute();
      }

      for (let recordIdx = 0; recordIdx < saleItemRecords.length; recordIdx++) {
        const it = saleItemRecords[recordIdx];
        const insertedItem = await trxAny
          .insertInto('sale_items')
          .values({
            sale_id: createdSaleId,
            product_id: it.product_id,
            product_name: it.product_name,
            qty: it.qty,
            unit_price: it.unit_price,
            line_total: it.line_total,
            line_discount: Number(it.line_discount || 0),
            net_unit_price: vanLineAllocations[recordIdx].netUnitPrice,
            net_line_total: vanLineAllocations[recordIdx].netLineTotal,
            allocated_discount: vanLineAllocations[recordIdx].allocatedDiscount,
            allocated_tax: vanLineAllocations[recordIdx].allocatedTax,
            cost_price: it.cost_price,
            consumer_price: it.consumer_price,
            pricing_tier_type: it.pricing_tier_type,
            unit_offer_savings: it.unit_offer_savings,
            unit_name: it.unit_name || 'قطعة',
            unit_multiplier: it.unit_multiplier || 1,
            is_bonus: Boolean(it.is_bonus),
            bonus_reason: it.bonus_reason || null,
            tenant_id: tenantId,
            account_id: accountId,
          })
          .returning(['id'])
          .executeTakeFirstOrThrow();
        // INV-VAN-FEFO-BATCHES: record which van batches this item consumed,
        // so a later edit/cancel can restore them like a shop sale.
        for (const alloc of vanBatchAllocations[recordIdx] || []) {
          await trxAny
            .insertInto('sale_pharmacy_batch_allocations')
            .values({
              tenant_id: tenantId,
              account_id: accountId,
              sale_id: createdSaleId,
              sale_item_id: Number(insertedItem.id),
              product_id: it.product_id,
              pharmacy_batch_id: alloc.pharmacyBatchId,
              quantity: alloc.quantity,
            })
            .execute();
        }
        // INV-VAN-GENERIC-FEFO: same, for the generic ledger.
        for (const alloc of vanInventoryBatchAllocations[recordIdx] || []) {
          await trxAny
            .insertInto('sale_inventory_batch_allocations')
            .values({
              tenant_id: tenantId,
              account_id: accountId,
              sale_id: createdSaleId,
              sale_item_id: Number(insertedItem.id),
              product_id: it.product_id,
              inventory_batch_id: alloc.inventoryBatchId,
              quantity: alloc.quantity,
            })
            .execute();
        }
      }

      if ((isCard || isInstapay) && totalSale > 0) {
        await trxAny
          .insertInto('sale_payments')
          .values({
            sale_id: createdSaleId,
            payment_channel: isCard ? 'card' : (payload.paymentMethod === 'vodafone_cash' ? 'vodafone_cash' : 'bank_transfer'),
            amount: totalSale,
            applied_amount: totalSale,
            tendered_amount: totalSale,
            change_amount: 0,
            card_rrn: payload.transferReference ? String(payload.transferReference).trim().slice(0, 64) : null,
            tenant_id: tenantId,
            account_id: accountId,
          })
          .execute();
      }

      if (isCash) {
        await trxAny
          .updateTable('van_sales_trips')
          .set({
            sales_amount: sql`sales_amount + ${totalSale}`,
            cash_collected: sql`cash_collected + ${totalSale}`,
            updated_at: sql`NOW()`,
          })
          .where('id', '=', payload.tripId)
          .where('tenant_id', '=', tenantId)
          .execute();
      } else if (isInstapay) {
        await trxAny
          .updateTable('van_sales_trips')
          .set({
            sales_amount: sql`sales_amount + ${totalSale}`,
            total_instapay_sales: sql`total_instapay_sales + ${totalSale}`,
            updated_at: sql`NOW()`,
          })
          .where('id', '=', payload.tripId)
          .where('tenant_id', '=', tenantId)
          .execute();
      } else if (isCard) {
        await trxAny
          .updateTable('van_sales_trips')
          .set({
            sales_amount: sql`sales_amount + ${totalSale}`,
            updated_at: sql`NOW()`,
          })
          .where('id', '=', payload.tripId)
          .where('tenant_id', '=', tenantId)
          .execute();
      } else if (isCredit) {
        await trxAny
          .updateTable('van_sales_trips')
          .set({
            sales_amount: sql`sales_amount + ${totalSale}`,
            credit_sales: sql`credit_sales + ${totalSale}`,
            updated_at: sql`NOW()`,
          })
          .where('id', '=', payload.tripId)
          .where('tenant_id', '=', tenantId)
          .execute();

        if (resolvedCustomerId) {
          await applyCustomerSubledgerEntry(trx, {
            customerId: resolvedCustomerId,
            entryType: 'sale_credit',
            amount: totalSale,
            note: `فاتورة بيع آجل ميدانية من المندوب (#${docNo})`,
            referenceType: 'sale',
            referenceId: createdSaleId,
            vanTripId: payload.tripId,
            tenantId,
            accountId,
          });
        }
      } else if (isSplit) {
        await trxAny
          .updateTable('van_sales_trips')
          .set({
            sales_amount: sql`sales_amount + ${totalSale}`,
            cash_collected: sql`cash_collected + ${cashPaid}`,
            credit_sales: sql`credit_sales + ${creditOwed}`,
            updated_at: sql`NOW()`,
          })
          .where('id', '=', payload.tripId)
          .where('tenant_id', '=', tenantId)
          .execute();

        if (resolvedCustomerId && creditOwed > 0) {
          await applyCustomerSubledgerEntry(trx, {
            customerId: resolvedCustomerId,
            entryType: 'sale_credit',
            amount: creditOwed,
            note: `فاتورة بيع ميدانية مجزأة (#${docNo}) - مسدد نقداً: ${cashPaid.toFixed(2)}، متبقي آجل: ${creditOwed.toFixed(2)}`,
            referenceType: 'sale',
            referenceId: createdSaleId,
            vanTripId: payload.tripId,
            tenantId,
            accountId,
          });
        }
      }

      // Post GL journal after customer_ledger so split sales can read their exact credit portion
      // Field stock, rep custody, customer debt and GL either all commit or all roll back.
      await this.accountingPosting.postSale(trx, createdSaleId, systemAuth);
      await this.accountingPosting.clearPostingFailure(trx, { tenantId, accountId }, 'sale', createdSaleId);

      // M18 (INV-REP-VAN-MONEY-AUDIT-ATTRIBUTION): one audit row per
      // field sale, in this same transaction — a rolled-back sale
      // leaves no audit trace, and a committed sale always has one.
      // The actor is the selling rep's linked login (resolved before
      // the transaction above); a rep with no linked login records
      // created_by null and is named in the details. The
      // function-check guards harnesses that pass a `{}` audit stub;
      // in production Nest always injects the real AuditService.
      if (this.audit && typeof this.audit.logWithExecutor === 'function') {
        await this.audit.logWithExecutor(
          trx,
          'بيع ميداني',
          `باع المندوب ${auditActor.repName} (#${Number(repId)}) الفاتورة ${docNo} للعميل ${customerName} بقيمة ${toBookMoney(totalSale)} (${payload.paymentMethod}) — نقداً ${toBookMoney(cashPaid)}، آجل ${toBookMoney(creditOwed)}${discountOverrideUsed && discountOverrideApprover ? ` — خصم فوق الحد المسموح باعتماد المشرف ${discountOverrideApprover.name}${discountOverrideApprover.id ? ` (#${discountOverrideApprover.id})` : ''} (${discountOverrideApprover.mode})` : ''}`,
          { userId: auditActor.userId, tenantId, accountId },
          { eventCode: AUDIT_EVENT_CODES.VAN_FIELD_SALE },
        );
      }
    });

    // GPS location learning after posting (best-effort, never blocks).
    if (resolvedCustomerId) {
      await recordSaleLocationLearning(this.anyDb, this.vanFraudRadarService, {
        tenantId,
        accountId,
        customerId: resolvedCustomerId,
        customerName,
        repId,
        tripId: payload.tripId,
        saleId: createdSaleId,
        docNo,
        creditOwed,
        lat: payload.deliveryGpsLat,
        lng: payload.deliveryGpsLng,
      });
    }

    return {
      ok: true,
      saleId: createdSaleId,
      docNo,
      // Echo the stored book-digits values exactly: re-rounding the
      // return at 2dp would report 100.13 for a stored 100.125 sale.
      total: toBookMoney(totalSale),
      subtotal: toBookMoney(subtotalSale),
      discount: toBookMoney(discountSale),
      // INV-VAN-PRICE-LIST-WIRING: the system cash discount, echoed
      // distinctly from the rep discount so the receipt can show the
      // two as separate lines.
      systemCashDiscountAmount: toBookMoney(systemCashDiscountAmount),
      paymentMethod: payload.paymentMethod,
      customerName,
      itemsCount: payload.items.length,
      cashPaid,
      creditOwed,
    };
  }
}

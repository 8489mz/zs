import { AppError } from '../../../../common/errors/app-error';
import { phoneIdentifiersMatch } from '../../../../common/utils/rep-linked-user.util';
import { computeInvoiceTotals } from '../../../../common/utils/invoice-totals';
import { getCashDiscountPercent, getVanRepDiscountCapPercent } from '../../../../common/utils/rep-settings.slice';
import { allocateInvoiceDiscount } from '../../engines/invoice-discount.engine';
import { decideOfflineCombinedDiscountGate } from '../../engines/pos-offline-sale.engine';
import { resolvePriceListDiscountCap } from '../../engines/price-list-discount-cap.engine';
import { resolveSaleServiceCharge } from '../../engines/sale-service-charge.engine';
import { resolvePricesIncludeTax, resolveSaleTaxRate } from '../../engines/sale-tax-rate.engine';
import {
  calculateCollectibleTotal,
  findBelowFloorSaleItems,
  roundSaleInvoiceTotals,
  roundSaleResidual,
} from '../../helpers/sales-write.helper';
import { assertTaxExemptionAllowed } from '../../helpers/prompt4-sale-gates.helper';
import type { CreateSaleContext, CreateSaleDeps } from './create-sale-types';

export class ComputeTotalsAndGatesService {
  constructor(
    private readonly getTenantSettingsMap: CreateSaleDeps['getTenantSettingsMap'],
    private readonly assertDiscountChangeAllowed: CreateSaleDeps['assertDiscountChangeAllowed'],
    private readonly authz: CreateSaleDeps['authz'],
    private readonly returnsService: CreateSaleDeps['returnsService'],
  ) {}

  /**
   * Phase 3 — settings, loyalty, discounts, service charge, tax, totals,
   * the expected-total check, discount allocation, the cost-floor check,
   * the exchange settlement and the collectible total. Facade L1006-1154.
   */
  async computeTotalsAndGates(ctx: CreateSaleContext): Promise<void> {
    const {
      trx,
      scope,
      normalized,
      payload,
      auth,
      customer,
      subtotal,
      preparedItems,
      productMap,
      exchange,
      moneyDigits,
      effectiveTerms,
    } = ctx;
    // Fetch loyalty and cashier settings from high-speed in-memory cache
    const settingsMap = await this.getTenantSettingsMap(trx, scope.tenantId);

    // Tax F1: the invoice tax rate is the tenant's configured rate or
    // 0 (exempt) — never whatever the client sent. resolveSaleTaxRate
    // throws SALE_TAX_RATE_MISMATCH before any totals, stock, or
    // journal work; the resolved rate replaces the payload rate so
    // the stored tax_rate and the computed totals agree exactly.
    // The legacy `tax_rate` spelling falls back behind `taxRate`,
    // mirroring the held-draft bill formatter's defensive read.
    await assertTaxExemptionAllowed(
      auth,
      normalized.taxRate,
      settingsMap.get('taxRate') ?? settingsMap.get('tax_rate'),
      Boolean(effectiveTerms),
      normalized.managerPin,
      (pin) => this.authz.authorizeDiscountOverride(pin, auth, trx),
    );
    normalized.taxRate = resolveSaleTaxRate(
      normalized.taxRate,
      settingsMap.get('taxRate') ?? settingsMap.get('tax_rate'),
    );
    normalized.pricesIncludeTax = resolvePricesIncludeTax(settingsMap.get('taxMode'));

    const loyaltyEnabledVal = settingsMap.get('loyaltyEnabled');
    const loyaltyEnabled = loyaltyEnabledVal === true || loyaltyEnabledVal === 'true';
    const pointsPer100Egp = Number(settingsMap.get('loyaltyPointsPer100Egp') ?? 10);
    const pointRedeemValue = Number(settingsMap.get('loyaltyPointRedeemValue') ?? 0.1);
    const minRedeemPoints = Number(settingsMap.get('loyaltyMinRedeemPoints') ?? 0);
    const maxDiscountPercentage = Number(settingsMap.get('loyaltyMaxDiscountPercentage') ?? 100);

    let effectiveDiscount = normalized.discount;
    let loyaltyDiscount = 0;
    let pointsAfterRedeem = Number(customer?.loyalty_points || 0);

    if (normalized.loyaltyPointsRedeemed > 0 && customer) {
      if (!loyaltyEnabled) {
        throw new AppError('برنامج نقاط الولاء معطل حالياً في إعدادات النظام', 'LOYALTY_PROGRAM_DISABLED', 400);
      }
      const availablePoints = Number(customer?.loyalty_points || 0);
      if (normalized.loyaltyPointsRedeemed > availablePoints + 0.001) {
        throw new AppError('رصيد نقاط الولاء غير كافٍ للاستبدال', 'INSUFFICIENT_LOYALTY_POINTS', 400);
      }
      if (minRedeemPoints > 0 && availablePoints < minRedeemPoints - 0.001) {
        throw new AppError(
          `الحد الأدنى لرصيد النقاط للاستبدال هو ${minRedeemPoints} نقطة`,
          'MIN_LOYALTY_POINTS_NOT_MET',
          400,
        );
      }
      if (!(pointRedeemValue > 0) || !Number.isFinite(pointRedeemValue)) {
        throw new AppError('قيمة نقطة الولاء في الإعدادات غير صالحة', 'LOYALTY_POINT_VALUE_INVALID', 400);
      }
      const calculatedDiscount = roundSaleResidual(normalized.loyaltyPointsRedeemed * pointRedeemValue, moneyDigits);
      const maxAllowedDiscount = roundSaleResidual(
        (subtotal * Math.min(100, Math.max(0, maxDiscountPercentage))) / 100,
        moneyDigits,
      );
      loyaltyDiscount = Math.min(calculatedDiscount, maxAllowedDiscount);
      effectiveDiscount = roundSaleResidual(effectiveDiscount + loyaltyDiscount, moneyDigits);
      // Only points actually converted under the cap are deducted;
      // the excess stays in the customer's balance.
      const actualPoints = Math.min(
        normalized.loyaltyPointsRedeemed,
        roundSaleResidual(loyaltyDiscount / pointRedeemValue, 2),
      );
      normalized.loyaltyPointsRedeemed = actualPoints;
      pointsAfterRedeem = Math.max(0, Number((availablePoints - actualPoints).toFixed(2)));
    }

    // INV-CONVERSION-LINE-DISCOUNTS-PRESERVED: per-line discounts are
    // discounts granted at conversion too, so they count toward the
    // gated amount alongside the header discount (the POS sends
    // lineDiscount too since INV-POS-LINE-DISCOUNT, so a direct
    // sale's gated amount includes its line discounts).
    const lineDiscountTotal = roundSaleResidual(
      normalized.items.reduce((sum, item) => sum + Number((item as { lineDiscount?: number }).lineDiscount || 0), 0),
      moneyDigits,
    );
    // Liquidation POS online coupon: the gated amount is net of the
    // EFFECTIVE terms — the terms resolved server-side from the
    // stored online order (resolveOnlineOrderTerms), not only terms
    // an internal caller passed in. The POS path passes no caller
    // terms, so reading the raw caller terms here ran an approved
    // online coupon above the manual cap through the cashier discount
    // gate. The strict order/items/qty match in load-sale-context
    // still binds the approval to exactly that order.
    const unapprovedDiscount = Math.max(
      0,
      roundSaleResidual(
        roundSaleResidual(normalized.discount - Number(effectiveTerms?.approvedDiscount || 0), moneyDigits) +
          lineDiscountTotal,
        moneyDigits,
      ),
    );
    // F1a (INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING): the tenant rep
    // cap binds EACH LINE's discount in POS too (per-line since
    // INV-VAN-DISCOUNT-CAP-PER-LINE, Mahmoud 2026-12-31). The portal path
    // enforces it; POS never did, so a rep posted 8% (4% line + 4%
    // invoice, Z-261121-16629) and 50% (25% + 25%, Z-261121-16630)
    // with no supervisor PIN. The cap applies ONLY when the seller
    // is a delivery rep WITH an active trip — the acting user linked
    // to a delivery_representatives row, by the same phone/username
    // link resolveRepLinkedUserId uses in reverse (rep.phone matches
    // the user's phone or username), AND ctx.vanTripAttribution
    // non-null (resolvePosTripAttribution found the rep's open trip).
    // A rep-linked seller with NO open trip is doing a plain retail
    // counter sale: the cap does not apply and the sale posts
    // without a PIN. Ordinary cashiers keep their tier
    // behaviour above, and the admin bypass stays exactly as it is
    // (INV-POS-ADMIN-DISCOUNT-AUTHORITY). The combined percent is
    // (line discounts + invoice discount) / gross subtotal — the
    // portal's combinedDiscountPercent definition. Note ctx subtotal
    // is NET of line discounts (buildPreparedSaleItem subtracts
    // them from each line total), so the gross base is subtotal +
    // lineDiscountTotal; using the net subtotal would read an exact
    // 5% as 5.13% and refuse a sale sitting on the cap. Rounded at
    // book digits before the comparison so an exact 5% never reads
    // as 5.000000000000001. Above the cap, only an approved supervisor
    // override (the same manager-PIN path the tier gate uses) lets
    // the sale through; anything else is refused with the named
    // 403 below. The zero-discount guard keeps discount-free sales
    // (the hot path) free of the two link lookups.
    const isAdminSellerForRepCap = auth.role === 'admin' || auth.role === 'super_admin';
    // F1a trip scope: ctx.vanTripAttribution is non-null exactly
    // when the seller is a linked rep with an ACTIVE van trip
    // (resolved pre-transaction by resolvePosTripAttribution). The
    // cap binds rep/trip sales only, so the condition sits on the
    // outer guard — an unattributed sale skips the two link lookups
    // below entirely, like the zero-discount guard keeps
    // discount-free sales off them.
    if (
      !isAdminSellerForRepCap &&
      !this.authz.hasPermission(auth, '*') &&
      unapprovedDiscount > 0.0001 &&
      ctx.vanTripAttribution !== null
    ) {
      // The rep link is the acting user's identifiers: the username
      // is in memory, the phone comes from the users row. Either
      // leg may match a delivery_representatives phone. Both reads
      // use selectAll + a JS filter on purpose: naming the phone
      // column in SQL would abort this open transaction (25P02) on
      // any harness whose users / delivery_representatives table
      // has no phone column, and a caught 42703 cannot un-abort it
      // (the portal hoists such reads before the transaction for
      // exactly this reason; here the transaction is already open,
      // so the read must never fail). select * returns whatever
      // columns exist, so a missing phone simply matches nothing.
      // In production both columns exist; rep rows per tenant are
      // few, so the tenant-wide read is cheap.
      const linkValues = [String(auth.username || '').trim()].filter((value) => value.length > 0);
      const actingUser = await trx
        .selectFrom('users')
        .selectAll()
        .where('id', '=', Number(auth.userId))
        .where('tenant_id', '=', scope.tenantId)
        .executeTakeFirst();
      for (const value of [actingUser?.phone, actingUser?.username]) {
        const trimmed = String(value || '').trim();
        if (trimmed.length > 0 && !linkValues.includes(trimmed)) linkValues.push(trimmed);
      }
      const repRows = await trx
        .selectFrom('delivery_representatives')
        .selectAll()
        .where('tenant_id', '=', scope.tenantId)
        .execute();
      const repLink = repRows.find((row) => linkValues.some((key) => phoneIdentifiersMatch(row.phone, key)));
      if (repLink) {
        const repCapPercent = await getVanRepDiscountCapPercent(trx, scope.tenantId);
        let supervisorOverrideApproved = false;
        const rawPin = String(normalized.managerPin || '').trim();
        if (rawPin) {
          try {
            await this.authz.authorizeDiscountOverride(rawPin, auth, trx);
            supervisorOverrideApproved = true;
          } catch {
            supervisorOverrideApproved = false;
          }
        }

        // Wave 2 #13: honor delivery_representatives.permissions discount flags
        // when the permissions payload is populated on the rep row (minimal test
        // harnesses without a permissions column keep backward-compatible behavior).
        const rawRepPerms = (repLink as Record<string, unknown>).permissions;
        if (rawRepPerms != null) {
          let parsedPerms: Record<string, unknown> | null = null;
          if (typeof rawRepPerms === 'string') {
            try {
              const p = JSON.parse(rawRepPerms);
              if (p && typeof p === 'object') parsedPerms = p as Record<string, unknown>;
            } catch {
              parsedPerms = null;
            }
          } else if (typeof rawRepPerms === 'object') {
            parsedPerms = rawRepPerms as Record<string, unknown>;
          }
          if (parsedPerms) {
            const unapprovedInvoiceDiscount = Math.max(
              0,
              roundSaleResidual(normalized.discount - Number(effectiveTerms?.approvedDiscount || 0), moneyDigits),
            );
            if (unapprovedInvoiceDiscount > 0.0001 && parsedPerms.can_give_invoice_discount === false) {
              throw new AppError(
                'صلاحية الخصم على الفاتورة (can_give_invoice_discount) مغلقة لهذا المندوب (خصم السطور فقط)',
                'REP_DISCOUNT_NOT_ALLOWED',
                403,
              );
            }
            if (lineDiscountTotal > 0.0001 && parsedPerms.can_give_discount === false && !supervisorOverrideApproved) {
              throw new AppError(
                'صلاحية منح الخصومات مغلقة لهذا المندوب ويتطلب الخصم اعتماد المشرف برمز PIN',
                'REP_DISCOUNT_NOT_ALLOWED',
                403,
              );
            }
          }
        }

        // Wave 2 #13: enforce the rep discount cap on EACH individual line too,
        // so a rep cannot hide a 40% line discount behind a large full-price item
        // to keep the invoice average under 5%.
        for (const item of normalized.items) {
          const itemLineDiscount = Math.max(
            0,
            roundSaleResidual(Number((item as { lineDiscount?: number }).lineDiscount || 0), moneyDigits),
          );
          if (!(itemLineDiscount > 0.0001)) continue;
          const itemGross = roundSaleResidual(
            Math.max(0, Number(item.qty || 0) * Number(item.price || 0)),
            moneyDigits,
          );
          const itemLineDiscountPct = roundSaleResidual(
            itemGross > 0 ? (itemLineDiscount / itemGross) * 100 : 100,
            moneyDigits,
          );
          if (itemLineDiscountPct > repCapPercent && !supervisorOverrideApproved) {
            throw new AppError(
              `الخصم على أحد بنود الفاتورة (${itemLineDiscountPct}%) يتجاوز سقف خصم المناديب (${repCapPercent}%) ويتطلب اعتماد المشرف برمز PIN`,
              'COMBINED_DISCOUNT_ABOVE_LIMIT_REQUIRES_SUPERVISOR_PIN',
              403,
            );
          }
        }

        // INV-VAN-DISCOUNT-CAP-PER-LINE (Mahmoud 2026-12-31): no
        // invoice-total gate. The unapproved invoice discount
        // allocates by line net and each line's TOTAL discount
        // (line + share) is judged against that line's gross, so
        // a deep discount on one item cannot hide inside a large
        // invoice average.
        const unapprovedInvoiceDiscount = Math.max(
          0,
          roundSaleResidual(normalized.discount - Number(effectiveTerms?.approvedDiscount || 0), moneyDigits),
        );
        if (unapprovedInvoiceDiscount > 0.0001 && !supervisorOverrideApproved) {
          const lineNets = normalized.items.map((item) =>
            Math.max(
              0,
              roundSaleResidual(
                Number(item.qty || 0) * Number(item.price || 0) -
                  Number((item as { lineDiscount?: number }).lineDiscount || 0),
                moneyDigits,
              ),
            ),
          );
          const cartNet = lineNets.reduce((sum, net) => sum + net, 0);
          for (let index = 0; index < normalized.items.length; index++) {
            const item = normalized.items[index];
            const itemGross = roundSaleResidual(
              Math.max(0, Number(item.qty || 0) * Number(item.price || 0)),
              moneyDigits,
            );
            if (!(itemGross > 0)) continue;
            const share = cartNet > 0 ? (unapprovedInvoiceDiscount * lineNets[index]) / cartNet : 0;
            const totalLineDiscount =
              Math.max(0, Number((item as { lineDiscount?: number }).lineDiscount || 0)) + share;
            const totalLineDiscountPct = roundSaleResidual((totalLineDiscount / itemGross) * 100, moneyDigits);
            if (totalLineDiscountPct > repCapPercent) {
              const maxAllowed = roundSaleResidual((repCapPercent / 100) * itemGross, moneyDigits);
              throw new AppError(
                `الخصم على أحد بنود الفاتورة (${totalLineDiscountPct}%) يتجاوز سقف خصم المناديب (${repCapPercent}%) — الحد الأقصى للصنف ${maxAllowed} ج.م. يرجى تخفيض الخصم أو إدخال رمز المشرف أو رفع سقف الخصم من الإعدادات.`,
                'COMBINED_DISCOUNT_ABOVE_LIMIT_REQUIRES_SUPERVISOR_PIN',
                403,
              );
            }
          }
        }
      }
    }
    // The cashier cap is measured on the net after line discounts (the
    // stored subtotal), as on edit and hold. The rep cap above keeps gross.
    await this.assertDiscountChangeAllowed(trx, auth, unapprovedDiscount, normalized.managerPin, subtotal);
    // INV-POS-OFFLINE-DRIFT-COMBINED-DISCOUNT-CAP: accepted offline
    // price drift stacks with the invoice/line discount under ONE
    // cap. The gate above judged the invoice discount against the
    // already-lowered subtotal, so 10% drift + 10% invoice discount
    // posted at 81% of the allowed price with no PIN. Above the
    // combined cap the same manager-PIN approval is required; the
    // tenant admin remains the approver, and drift alone inside
    // the cap still posts without one.
    if (ctx.isOfflineSyncSale && Number(ctx.offlinePriceDriftAmount || 0) > 0.0001) {
      const combinedCap = resolvePriceListDiscountCap(settingsMap);
      const combinedGate = decideOfflineCombinedDiscountGate({
        isOfflineSyncSale: true,
        driftAmount: Number(ctx.offlinePriceDriftAmount || 0),
        unapprovedDiscount,
        grossDiscountBase: subtotal,
        capPercent: combinedCap.capPercent,
        fixedCapAmount: combinedCap.fixedCapAmount,
      });
      const isAdminForCombinedGate = auth.role === 'admin' || auth.role === 'super_admin';
      if (combinedGate.needsManagerPin && !isAdminForCombinedGate && !this.authz.hasPermission(auth, '*')) {
        await this.authz.authorizeDiscountOverride(String(normalized.managerPin || '').trim(), auth, trx);
      }
    }
    // Online twin of the gate above: a price cut and a discount are each capped
    // alone, so stacked they beat the cap. manualPriceReductions holds only
    // cashier edits (measured from offer/list price, approved terms skipped).
    if (!ctx.isOfflineSyncSale) {
      const reductionAmount = roundSaleResidual(
        (ctx.manualPriceReductions || []).reduce((sum, line) => sum + line.reductionAmount, 0),
        moneyDigits,
      );
      // A plain rounding discount (same allowance as assertDiscountChangeAllowed) stays free.
      const configuredAllowance = Number(settingsMap.get('posSmallDiscountFlatAllowance'));
      const flatAllowance = Number.isFinite(configuredAllowance) && configuredAllowance >= 0 ? configuredAllowance : 2;
      if (reductionAmount > 0.0001 && unapprovedDiscount > flatAllowance + 0.0001) {
        const combinedCap = resolvePriceListDiscountCap(settingsMap);
        const combinedGate = decideOfflineCombinedDiscountGate({
          isOfflineSyncSale: false,
          appliesToOnlineSale: true,
          driftAmount: reductionAmount,
          unapprovedDiscount,
          grossDiscountBase: subtotal,
          capPercent: combinedCap.capPercent,
          fixedCapAmount: combinedCap.fixedCapAmount,
        });
        const isAdminForCombinedGate = auth.role === 'admin' || auth.role === 'super_admin';
        // Without canDiscount the discount gate above has already verified this PIN.
        if (
          combinedGate.needsManagerPin &&
          !isAdminForCombinedGate &&
          !this.authz.hasPermission(auth, '*') &&
          this.authz.hasPermission(auth, 'canDiscount')
        ) {
          await this.authz.authorizeDiscountOverride(String(normalized.managerPin || '').trim(), auth, trx);
        }
      }
    }
    if (effectiveDiscount > subtotal) throw new AppError('Discount cannot exceed subtotal', 'INVALID_DISCOUNT', 400);
    // R4-A (INV-REST-SALE-MONEY-TRUTH): the dine-in service charge
    // is a tenant decision, not a client assertion — same shape as
    // the Tax F1 gate above. The engine returns null for a non-POS
    // source (the charge stays exactly as sent) and 0 for a
    // non-dine-in order or a disabled charge; otherwise it
    // recomputes (subtotal - effectiveDiscount) x percent at book
    // digits. This overwrite happens BEFORE computeInvoiceTotals,
    // so the stored sales.service_charge, the totals, the tender
    // allocation and postSale all consume the recomputed truth.
    const recomputedServiceCharge = resolveSaleServiceCharge({
      orderType: normalized.orderType,
      source: normalized.source === 'dashboard' && !effectiveTerms ? 'pos' : normalized.source,
      enabled:
        settingsMap.get('restaurantServiceChargeEnabled') ?? settingsMap.get('restaurant_service_charge_enabled'),
      percent: settingsMap.get('restaurantServiceChargePercent') ?? settingsMap.get('restaurant_service_charge_rate'),
      netBase: subtotal - effectiveDiscount,
      digits: moneyDigits,
    });
    if (recomputedServiceCharge !== null) normalized.serviceCharge = recomputedServiceCharge;
    // Pre-round the sale-side totals to book digits before allocation
    // (INV-SALE-TAX-BOOK-DIGITS-PRE-ROUND): computeInvoiceTotals
    // always rounds to 3 decimals, but the allocation engine fails
    // closed on anything finer than book digits. The shared totals
    // util is untouched; postSale re-rounds these same book-digits
    // values, so the journal legs are unchanged.
    let { taxAmount, total } = roundSaleInvoiceTotals(
      computeInvoiceTotals(
        subtotal,
        effectiveDiscount,
        normalized.taxRate,
        normalized.pricesIncludeTax,
        normalized.deliveryFee,
        normalized.serviceCharge,
        Number(normalized.tipAmount || 0),
        moneyDigits,
      ),
      moneyDigits,
    );
    const declaredLegs = normalized.payments || [];
    const fallbackChannel = ['card', 'wallet', 'instapay'].includes(normalized.paymentChannel)
      ? normalized.paymentChannel
      : 'cash';
    const isImmediateCashSale =
      normalized.paymentType === 'cash' &&
      String(normalized.orderType || '').trim() !== 'delivery' &&
      (declaredLegs.length === 0
        ? fallbackChannel === 'cash'
        : declaredLegs.every((entry) => entry.paymentChannel === 'cash'));
    const tenantCashDiscountPercent =
      isImmediateCashSale && effectiveTerms?.suppressSystemCashDiscount !== true
        ? await getCashDiscountPercent(trx, scope.tenantId)
        : 0;

    // R5-A (INV-REST-TOTALS-TRUTH-2, R-I53): the POS sends the total
    // it displayed as expectedTotal. The server never trusts it —
    // it cross-checks it against the total it just recomputed, and a
    // drift bigger than one minor unit is a loud 422 naming both
    // totals, never a silently posted wrong invoice. When the tenant
    // has a cashDiscountPercent active on immediate cash sales, accept
    // either the pre-cash-discount total (legacy callers) or the
    // post-cash-discount previewed net total (POS preview).
    if (normalized.expectedTotal != null && Number(normalized.expectedTotal) > 0) {
      const tolerance = Math.pow(10, -moneyDigits);
      const expectedNum = Number(normalized.expectedTotal);
      let matchesExpected = Math.abs(total - expectedNum) <= tolerance;
      if (!matchesExpected && isImmediateCashSale && tenantCashDiscountPercent > 0) {
        const previewBase = roundSaleResidual(subtotal - effectiveDiscount, moneyDigits);
        const previewCashDisc =
          previewBase > 0 ? roundSaleResidual(previewBase * (tenantCashDiscountPercent / 100), moneyDigits) : 0;
        if (previewCashDisc > 0 && previewCashDisc < previewBase) {
          const previewNet = roundSaleInvoiceTotals(
            computeInvoiceTotals(
              subtotal,
              roundSaleResidual(effectiveDiscount + previewCashDisc, moneyDigits),
              normalized.taxRate,
              normalized.pricesIncludeTax,
              normalized.deliveryFee,
              normalized.serviceCharge,
              Number(normalized.tipAmount || 0),
              moneyDigits,
            ),
            moneyDigits,
          ).total;
          matchesExpected = Math.abs(previewNet - expectedNum) <= tolerance;
        }
      }
      if (!matchesExpected) {
        throw new AppError(
          `إجمالي الفاتورة المعروض (${expectedNum}) لا يطابق الإجمالي المحسوب (${total})`,
          'SALE_TOTAL_MISMATCH',
          422,
        );
      }
    }
    let { taxAmount: itemOnlyTaxAmount } = roundSaleInvoiceTotals(
      computeInvoiceTotals(
        subtotal,
        effectiveDiscount,
        normalized.taxRate,
        normalized.pricesIncludeTax,
        0,
        0,
        0,
        moneyDigits,
      ),
      moneyDigits,
    );
    let allocatedLines = allocateInvoiceDiscount({
      lines: preparedItems.map((item) => ({ lineTotal: item.lineTotal, qty: item.qty })),
      invoiceDiscount: effectiveDiscount,
      invoiceTax: itemOnlyTaxAmount,
      pricesIncludeTax: normalized.pricesIncludeTax,
      digits: moneyDigits,
    });
    let allocationByItem = new Map(preparedItems.map((item, index) => [item, allocatedLines[index]]));
    if (normalized.storeCreditUsed > total + 0.0001)
      throw new AppError('Store credit cannot exceed invoice total', 'INVALID_STORE_CREDIT', 400);

    // Distribute the invoice discount across lines before checking the real selling floor.
    // INV-SALE-EDIT-COST-FLOOR: the floor computation is the shared
    // findBelowFloorSaleItems helper, also called by updateSale.
    const belowFloorItems = findBelowFloorSaleItems(
      preparedItems.map((item) => {
        const product = productMap.get(item.productId);
        return {
          productId: item.productId,
          isService: item.isService,
          costPrice: item.costPrice,
          unitMultiplier: item.unitMultiplier,
          qty: item.qty,
          minSellingPrice: Number(product?.min_selling_price || 0),
          effectiveAllowedUnitPrice: item.effectiveAllowedUnitPrice,
          netLineTotal: allocationByItem.get(item)!.netLineTotal,
        };
      }),
    );
    // INV-POS-ADMIN-DISCOUNT-AUTHORITY: an admin selling below the
    // floor is not blocked (the admin is the approver); the lines are
    // still recorded in the sale note below. A cashier still needs the
    // manager approval.
    // INV-OFFLINE-SYNC-BELOW-FLOOR-GATE: the approval is required
    // for offline sync exactly as for an online sale — no
    // special-case swallow. A failed override throws here
    // (MANAGER_AUTH_REQUIRED for a missing PIN, MANAGER_AUTH_INVALID
    // for a wrong one) and the sync fails before any stock, journal
    // or tender work, so a below-floor offline sale is rejected,
    // not posted with a note tag. The cashier sells at full price
    // offline and settles the discount later. The 5% rep cap above
    // already throws the same way, so the two gates are consistent.
    const isAdminSeller = auth.role === 'admin' || auth.role === 'super_admin';
    let floorApproval: CreateSaleContext['floorApproval'] = null;
    // Van critical P1 item 2: an applied price-list line above the
    // discount cap or below the selling floor (legacy lists included,
    // whoever created them) requires the same manager PIN approval
    // before posting — prepare-sale-items judged the line and did not
    // let it lower the floor above. One authorization covers both
    // gates; floorApproval is recorded only for below-floor lines so
    // the sale note never tags an empty below-floor list. The admin
    // authority above is unchanged (the tenant admin is the approver).
    const priceListPinItems = preparedItems.filter((item) => item.priceListNeedsManagerPin);
    if ((belowFloorItems.length || priceListPinItems.length) && !isAdminSeller) {
      const approval = await this.authz.authorizeDiscountOverride(normalized.managerPin, auth, trx);
      if (belowFloorItems.length) floorApproval = approval;
    }

    // INV-VAN-PRICE-LIST-WIRING (F8): the SYSTEM cash discount in
    // POS — the portal path (execute-field-sale-internal) computes
    // it server-side from the tenant cashDiscountPercent setting
    // and POS never did, so an immediate-cash sale posted the full
    // price while the same sale in the field got the discount.
    // Immediate cash only: paymentType 'cash' with every declared
    // tender leg on the cash channel (no legs = no leg is invented
    // any more — WC2c removed the tender fallback for cash sales,
    // so a no-legs cash sale fails the underpaid-cash gate
    // downstream instead of posting as paid) — card, wallet,
    // instapay and mixed tenders never see it, exactly like the
    // portal's card/instapay/split branches — and never a delivery:
    // the POS COD model treats any cash-paid delivery as cash out
    // for collection, not cash in hand at posting. Applied AFTER the
    // rep-cap check above (a rep at the 5% cap still posts with the
    // cash discount, no PIN — the portal's rule), after the
    // expected-total check (the frontend displays the pre-discount
    // total, so the check compares against that) and after the
    // line allocation + floor check (the portal never allocates
    // the system discount to lines). The base is the net
    // (subtotal − invoice discount), the portal's totalSale base,
    // and — like the portal — the amount joins effectiveDiscount
    // so the stored discount and the tax base both carry it, while
    // systemCashDiscountAmount is also stored distinctly on the
    // sale for the invoice to show it separately.
    let systemCashDiscountAmount = 0;
    if (isImmediateCashSale) {
      const cashDiscountPercent = tenantCashDiscountPercent;
      const cashDiscountBase = roundSaleResidual(subtotal - effectiveDiscount, moneyDigits);
      if (cashDiscountPercent > 0 && cashDiscountBase > 0) {
        const computed = roundSaleResidual(cashDiscountBase * (cashDiscountPercent / 100), moneyDigits);
        if (computed > 0 && computed < cashDiscountBase) {
          systemCashDiscountAmount = computed;
          effectiveDiscount = roundSaleResidual(effectiveDiscount + systemCashDiscountAmount, moneyDigits);
          const recomputed = roundSaleInvoiceTotals(
            computeInvoiceTotals(
              subtotal,
              effectiveDiscount,
              normalized.taxRate,
              normalized.pricesIncludeTax,
              normalized.deliveryFee,
              normalized.serviceCharge,
              Number(normalized.tipAmount || 0),
              moneyDigits,
            ),
            moneyDigits,
          );
          taxAmount = recomputed.taxAmount;
          total = recomputed.total;
          itemOnlyTaxAmount = roundSaleInvoiceTotals(
            computeInvoiceTotals(
              subtotal,
              effectiveDiscount,
              normalized.taxRate,
              normalized.pricesIncludeTax,
              0,
              0,
              0,
              moneyDigits,
            ),
            moneyDigits,
          ).taxAmount;
          // INV-CORE5-ALLOCATION-AFTER-CASH-DISCOUNT: the system cash
          // discount joined effectiveDiscount AFTER the line allocation
          // above, so the stored allocated_discount/allocated_tax still
          // described the pre-discount invoice: SUM(allocated_tax) no
          // longer equalled itemOnlyTaxAmount and ZATCA/ETA documents
          // and returns priced from stale shares. Re-run the allocation
          // on the final discount/tax and assert the sums reconcile.
          allocatedLines = allocateInvoiceDiscount({
            lines: preparedItems.map((item) => ({ lineTotal: item.lineTotal, qty: item.qty })),
            invoiceDiscount: effectiveDiscount,
            invoiceTax: itemOnlyTaxAmount,
            pricesIncludeTax: normalized.pricesIncludeTax,
            digits: moneyDigits,
          });
          allocationByItem = new Map(preparedItems.map((item, index) => [item, allocatedLines[index]]));
          const allocatedTaxSum = roundSaleResidual(
            allocatedLines.reduce((sum, line) => sum + line.allocatedTax, 0),
            moneyDigits,
          );
          const allocatedDiscountSum = roundSaleResidual(
            allocatedLines.reduce((sum, line) => sum + line.allocatedDiscount, 0),
            moneyDigits,
          );
          if (
            Math.abs(allocatedTaxSum - itemOnlyTaxAmount) > Math.pow(10, -moneyDigits) / 2 ||
            Math.abs(allocatedDiscountSum - effectiveDiscount) > Math.pow(10, -moneyDigits) / 2
          ) {
            throw new AppError(
              'توزيع الخصم والضريبة على بنود الفاتورة لا يطابق إجمالي الفاتورة',
              'SALE_ALLOCATION_MISMATCH',
              422,
            );
          }
        }
      }
    }

    if (exchange) {
      const settlement = await this.returnsService.settleExchangeReturn(
        trx,
        exchange,
        total,
        payload.exchangeRefundMethod || 'cash',
        auth,
        normalized.managerPin || payload.managerPin,
      );
      normalized.storeCreditUsed = settlement.appliedCredit;
      if (!customer) throw new AppError('عميل الاستبدال غير موجود', 'CUSTOMER_NOT_FOUND', 404);
      const refreshed = await trx
        .selectFrom('customers')
        .select('store_credit_balance')
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', normalized.customerId!)
        .forUpdate()
        .executeTakeFirstOrThrow();
      customer.store_credit_balance = refreshed.store_credit_balance;
    }
    const collectibleTotal = calculateCollectibleTotal(total, normalized.storeCreditUsed, moneyDigits);
    ctx.settingsMap = settingsMap;
    ctx.loyaltyEnabled = loyaltyEnabled;
    ctx.pointsPer100Egp = pointsPer100Egp;
    ctx.pointRedeemValue = pointRedeemValue;
    ctx.minRedeemPoints = minRedeemPoints;
    ctx.maxDiscountPercentage = maxDiscountPercentage;
    ctx.effectiveDiscount = effectiveDiscount;
    ctx.loyaltyDiscount = loyaltyDiscount;
    ctx.pointsAfterRedeem = pointsAfterRedeem;
    ctx.taxAmount = taxAmount;
    ctx.total = total;
    ctx.itemOnlyTaxAmount = itemOnlyTaxAmount;
    ctx.allocatedLines = allocatedLines;
    ctx.allocationByItem = allocationByItem;
    ctx.belowFloorItems = belowFloorItems;
    ctx.isAdminSeller = isAdminSeller;
    ctx.floorApproval = floorApproval;
    ctx.collectibleTotal = collectibleTotal;
    ctx.systemCashDiscountAmount = systemCashDiscountAmount;
    ctx.manualHeaderDiscount = Math.max(
      0,
      roundSaleResidual(normalized.discount - Number(effectiveTerms?.approvedDiscount || 0), moneyDigits),
    );
    ctx.lineDiscountTotal = lineDiscountTotal;
  }
}

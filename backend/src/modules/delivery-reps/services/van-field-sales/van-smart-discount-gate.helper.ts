import type { Kysely, Transaction } from '../../../../database/kysely';
import type { Database } from '../../../../database/database.types';
import { AppError } from '../../../../common/errors/app-error';
import { consumeDiscountOtpAtomic } from '../van-discount-approval-otp.service';

/**
 * Smart-discount gate (owner decision 2026-12-24): the supervisor
 * PIN is back for ONE gate only — a rep discount that exceeds the
 * tenant cap % OR pushes a line's net below its frozen cost. The
 * sale then stops with two options: enter the supervisor code
 * (given by phone) or reduce the discount. Every other PIN removal
 * stands (credit ceiling, bonus, card/wallet, geofence,
 * settlement). The PIN is verified ONCE before the sale transaction
 * (the pin gate records suspicion on the pool handle, which must
 * never run inside the open sale transaction). Only these discount
 * gates consume the approval: a wrong/absent PIN blocks exactly
 * here, with the two-options message; a PIN sent with an in-limit
 * sale is verified but unused and changes nothing. The PIN itself
 * is never stored — only the approver is recorded (invoice note +
 * audit) when the approval is actually used. Rep-facing messages
 * never reveal cost or margin.
 */

export interface SmartDiscountGateContext {
  radar: { recordSuspicionEvent: (params: any) => Promise<any> };
  tenantId: string;
  accountId: string;
  repId: number;
  tripId: number;
  customerId: number | null;
  customerName: string | null;
  toBookMoney: (value: number) => number;
}

export class VanSmartDiscountGate {
  approver: { name: string; id: number | null; mode: string; otpId?: number } | null = null;
  used = false;

  static async resolve(
    verifySupervisorPin: (...args: any[]) => any,
    tenantId: string,
    pinInput: string,
    repId: number,
    accountId: string,
  ): Promise<VanSmartDiscountGate> {
    const gate = new VanSmartDiscountGate();
    if (!pinInput) return gate;
    try {
      const approval = await verifySupervisorPin(tenantId, pinInput, repId, undefined, accountId);
      if (approval?.approved) {
        gate.approver = {
          name: String(approval.supervisorName || 'اعتماد المدير'),
          id: approval.supervisorId != null ? Number(approval.supervisorId) : null,
          mode: String(approval.approvalMode || 'pin'),
          otpId: approval.otpId != null ? Number(approval.otpId) : undefined,
        };
      }
    } catch {
      // Wrong PIN / self-approval: the pin gate already recorded
      // the suspicion event. The discount gates refuse with the
      // two-options message; nothing else changes.
      gate.approver = null;
    }
    return gate;
  }

  /** True when a triggered gate may pass on the verified approval. */
  approved(): boolean {
    if (!this.approver) return false;
    this.used = true;
    return true;
  }

  /**
   * Atomically consumes a one-time discount OTP inside the committing
   * sale transaction. No-op for PIN/account approvals or when the
   * sale stayed inside the rep's normal discount cap.
   */
  async consumeOtpIfUsed(
    trx: Kysely<Database> | Transaction<Database>,
    ctx: { tenantId: string; saleId: number; docNo: string; repId: number },
  ): Promise<void> {
    if (!this.used || !this.approver?.otpId) return;
    await consumeDiscountOtpAtomic(trx, {
      tenantId: ctx.tenantId,
      otpId: this.approver.otpId,
      saleId: ctx.saleId,
      docNo: ctx.docNo,
      repId: ctx.repId,
    });
  }

  private async refuse(
    ctx: SmartDiscountGateContext,
    titleAr: string,
    detailsAr: string,
    attemptedAmount: number,
    message: string,
    code: string,
  ): Promise<never> {
    await ctx.radar.recordSuspicionEvent({
      tenantId: ctx.tenantId,
      accountId: ctx.accountId,
      repId: ctx.repId,
      tripId: ctx.tripId,
      customerId: ctx.customerId,
      customerName: ctx.customerName,
      eventCode: 'VAN_SUSPICION_DISCOUNT_ABOVE_LIMIT',
      wasBlocked: true,
      severity: 'high',
      titleAr,
      detailsAr,
      attemptedAmount,
    });
    throw new AppError(message, code, 403);
  }

  /** Line discount % against the tenant cap (percent pre-rounded). */
  async assertLineWithinCap(
    ctx: SmartDiscountGateContext,
    args: { productName: string; lineDiscountPercent: number; discountCapPercent: number; discountAmount: number },
  ): Promise<void> {
    if (args.lineDiscountPercent <= args.discountCapPercent || this.approved()) return;
    await this.refuse(
      ctx,
      'محاولة خصم على سطر فوق سقف خصم المناديب',
      `حاول المندوب منح خصم على الصنف "${args.productName}" بقيمة ${ctx.toBookMoney(args.discountAmount)} ج.م (${args.lineDiscountPercent}%) متجاوزاً سقف خصم المناديب (${args.discountCapPercent}%) بدون كود مشرف صحيح.`,
      ctx.toBookMoney(args.discountAmount),
      `الخصم على الصنف «${args.productName}» (${args.lineDiscountPercent}%) يتجاوز الحد المسموح للمندوب (${args.discountCapPercent}%). يرجى إدخال رمز المشرف أو تخفيض الخصم ضمن الحد المسموح.`,
      'LINE_DISCOUNT_ABOVE_LIMIT',
    );
  }

  /**
   * Cost floor, line stage: a rep discount may not push the line's
   * net below the item's frozen cost without the supervisor code.
   * A thin-margin item (sugar: 2% margin) therefore stops at a 3%
   * discount even inside the cap, and a deliberate clearance below
   * cost goes through the PIN. A system price already below cost
   * with NO rep discount is management's pricing, not judged here.
   */
  async assertLineAboveCost(
    ctx: SmartDiscountGateContext,
    args: {
      productName: string;
      isBonus: boolean;
      repLineDiscount: number;
      costLineTotal: number;
      netLineTotal: number;
    },
  ): Promise<void> {
    if (
      args.isBonus ||
      args.repLineDiscount <= 0 ||
      args.costLineTotal <= 0 ||
      args.netLineTotal + 0.001 >= args.costLineTotal ||
      this.approved()
    ) {
      return;
    }
    await this.refuse(
      ctx,
      'محاولة خصم ينزّل بصافي سطر تحت تكلفته',
      `حاول المندوب منح خصم على الصنف "${args.productName}" بقيمة ${args.repLineDiscount} ج.م ينزّل بصافي السطر تحت تكلفته المجمدة بدون كود مشرف صحيح.`,
      args.repLineDiscount,
      `الخصم على الصنف «${args.productName}» يتجاوز الحد المسموح لهذا الصنف. يرجى إدخال رمز المشرف أو تخفيض الخصم.`,
      'DISCOUNT_ABOVE_ITEM_LIMIT',
    );
  }

  /** Combined line + invoice discount % against the tenant cap. */
  async assertCombinedWithinCap(
    ctx: SmartDiscountGateContext,
    args: {
      combinedDiscount: number;
      combinedDiscountPercent: number;
      discountCapPercent: number;
      repLineDiscountTotal: number;
      invoiceCashDiscount: number;
    },
  ): Promise<void> {
    if (args.combinedDiscountPercent <= args.discountCapPercent || this.approved()) return;
    await this.refuse(
      ctx,
      'محاولة خصم إجمالي فوق سقف خصم المناديب',
      `حاول المندوب منح خصم إجمالي بقيمة ${args.combinedDiscount} ج.م (${args.combinedDiscountPercent}%) — خصم السطور ${args.repLineDiscountTotal} ج.م + خصم فاتورة ${args.invoiceCashDiscount} ج.م — متجاوزاً سقف خصم المناديب (${args.discountCapPercent}%) بدون كود مشرف صحيح.`,
      args.combinedDiscount,
      `الخصم الإجمالي على الفاتورة (${args.combinedDiscountPercent}%) يتجاوز الحد المسموح للمندوب (${args.discountCapPercent}%). يرجى إدخال رمز المشرف أو تخفيض الخصم ضمن الحد المسموح.`,
      'DISCOUNT_ABOVE_LIMIT',
    );
  }

  /**
   * Cost floor, invoice stage: the allocated share of the rep
   * invoice discount can push a line's net below its frozen cost
   * even when every line discount alone stayed above it.
   */
  async assertInvoiceAllocationAboveCost(
    ctx: SmartDiscountGateContext,
    args: {
      productName: string;
      isService: boolean;
      repLineDiscount: number;
      allocatedShare: number;
      costLineTotal: number;
      netLineTotal: number;
      invoiceCashDiscount: number;
    },
  ): Promise<void> {
    if (
      args.isService ||
      args.repLineDiscount + args.allocatedShare <= 0 ||
      args.costLineTotal <= 0 ||
      args.netLineTotal + 0.001 >= args.costLineTotal ||
      this.approved()
    ) {
      return;
    }
    await this.refuse(
      ctx,
      'محاولة خصم فاتورة ينزّل بصافي سطر تحت تكلفته',
      `حاول المندوب منح خصم فاتورة بقيمة ${args.invoiceCashDiscount} ج.م ينزّل بصافي سطر الصنف "${args.productName}" تحت تكلفته المجمدة بدون كود مشرف صحيح.`,
      args.invoiceCashDiscount,
      `الخصم على الصنف «${args.productName}» يتجاوز الحد المسموح لهذا الصنف. يرجى إدخال رمز المشرف أو تخفيض الخصم.`,
      'DISCOUNT_ABOVE_ITEM_LIMIT',
    );
  }

  /**
   * Selling-floor check in the exact POS shape: each line's net
   * total — after its line discount and allocated invoice-discount
   * share — against the floor. Below it the sale is refused —
   * UNLESS the supervisor approval was actually used at a
   * smart-discount gate above (clearance below cost included);
   * double-blocking would make the PIN approval useless. A
   * verified-but-unused PIN does not satisfy the floor.
   */
  assertAboveSellingFloor(
    floorLineInputs: Array<{ productId: number; productName: string }>,
    floorAllocations: Array<{ netLineTotal: number }> | null,
    saleItemRecords: Array<{ line_total?: unknown }>,
    findBelowFloorSaleItems: (lines: any[]) => number[],
  ): void {
    if (floorLineInputs.length === 0 || this.used) return;
    const belowFloorIds = findBelowFloorSaleItems(
      floorLineInputs.map((line, index) => ({
        ...line,
        netLineTotal: floorAllocations
          ? floorAllocations[index].netLineTotal
          : Number(saleItemRecords[index].line_total || 0),
      })),
    );
    if (belowFloorIds.length === 0) return;
    const names = floorLineInputs
      .filter((line) => belowFloorIds.includes(line.productId))
      .map((line) => `"${line.productName}"`)
      .join('، ');
    throw new AppError(
      `سعر بيع الصنف ${names} بعد الخصومات أقل من الحد الأدنى المعتمد (التكلفة أو أقل سعر بيع)؛ لا يُسمح بالبيع دون الحد الأدنى، يرجى تخفيض الخصم.`,
      'VAN_SALE_BELOW_FLOOR',
      403,
    );
  }
}

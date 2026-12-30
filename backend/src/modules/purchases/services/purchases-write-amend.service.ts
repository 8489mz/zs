/**
 * PurchasesWriteAmendService — INV-PURCHASE-CANCEL-AMEND.
 *
 * Correcting a POSTED purchase invoice is cancel + reissue in ONE
 * transaction, never an in-place edit: the original is reversed whole
 * (stock/WAC, supplier ledger or drawer cash, mirror journal) through
 * the canonical cancel core, and the replacement is posted through the
 * canonical create core with amended_from_purchase_id pointing back.
 * A create failure rolls the cancellation back — the original stays
 * posted, untouched. Downstream consumption (returns, settled
 * payments, closed shift/period, sold goods, posted stock count)
 * refuses up front via the shared guard assessment; the way out is a
 * purchase return / adjustment document.
 *
 * Idempotency mirrors createPurchase: service-level reservation,
 * operationType 'purchase_amend', hash over old id + reason +
 * replacement (never the manager secret), committed inside the same
 * transaction through the create core's onBeforeCommit.
 */
import { Injectable } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { TransactionHelper } from '../../../database/helpers/transaction.helper';
import { AuditService } from '../../../core/audit/audit.service';
import { IdempotencyService } from '../../../core/idempotency/idempotency.service';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { AppError } from '../../../common/errors/app-error';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AmendPurchaseDto } from '../dto/amend-purchase.dto';
import { UpsertPurchaseDto } from '../dto/upsert-purchase.dto';
import { PurchasesWriteCancelService } from './purchases-write-cancel.service';
import { PurchasesWriteCreateService } from './purchases-write-create.service';
import {
  assessPurchaseCancelAmendBlock,
  type AssertOriginalPeriodOpen,
} from '../helpers/purchase-cancel-amend-guards.helper';
import { resolvePurchaseCashRestore, type PurchaseCashLeg } from '../helpers/purchase-drawer-cash.helper';
import { assertSupplierInvoiceNumberGate } from '../helpers/supplier-invoice-number-gate.helper';
import { normalizeBillNumber } from '../engines/duplicate-bill-detector.engine';

export interface PurchasesWriteAmendDeps {
  db: Kysely<Database>;
  tx: TransactionHelper;
  audit: AuditService;
  idempotency: IdempotencyService;
  cancelService: PurchasesWriteCancelService;
  createService: PurchasesWriteCreateService;
  assertManagerApprovalForPurchaseChange: (secret: string, auth: AuthContext) => Promise<void>;
  assertPeriodOpen: AssertOriginalPeriodOpen;
  buildPurchaseMutationResponse: (
    purchaseId: number,
    auth: AuthContext,
    extras?: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
}

export interface PurchaseAmendEligibility {
  amendable: boolean;
  blockedCode: string | null;
  blockedReason: string | null;
}

@Injectable()
export class PurchasesWriteAmendService {
  constructor(private readonly deps: PurchasesWriteAmendDeps) {}

  /** Non-throwing assessment for the detail card (404 aside). */
  async getAmendEligibility(purchaseId: number, auth: AuthContext): Promise<PurchaseAmendEligibility> {
    const scope = requireTenantScope(auth);
    const purchase = await this.deps.db
      .selectFrom('purchases')
      .selectAll()
      .where('id', '=', purchaseId)
      .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
      .executeTakeFirst();
    if (!purchase) throw new AppError('Purchase not found', 'PURCHASE_NOT_FOUND', 404);
    const shapeBlock = this.assessAmendableShape(purchase as unknown as Record<string, unknown>);
    if (shapeBlock) return { amendable: false, blockedCode: shapeBlock.code, blockedReason: shapeBlock.message };
    // Read-only transaction: the period assessment takes the accounting
    // advisory xact lock, which must not outlive the check.
    const block = await this.deps.tx.runInTransaction(this.deps.db, async (trx) =>
      assessPurchaseCancelAmendBlock(trx, {
        tenantId: scope.tenantId,
        purchase: purchase as unknown as Record<string, unknown>,
        mode: 'amend',
        assertPeriodOpen: this.deps.assertPeriodOpen,
      }),
    );
    return block
      ? { amendable: false, blockedCode: block.code, blockedReason: block.message }
      : { amendable: true, blockedCode: null, blockedReason: null };
  }

  private assessAmendableShape(purchase: Record<string, unknown>): { code: string; message: string } | null {
    if (purchase.status === 'cancelled') {
      return { code: 'PURCHASE_AMEND_ALREADY_CANCELLED', message: 'الفاتورة ملغاة بالفعل؛ لا يمكن تصحيحها' };
    }
    if (purchase.lifecycle_status === 'grn_bill') {
      return {
        code: 'GRNI_BILL_IMMUTABLE',
        message: 'لا يمكن تصحيح فاتورة GRN بعد تسوية الاستحقاق؛ يلزم إشعار دائن محاسبي',
      };
    }
    if (purchase.status !== 'posted' || purchase.lifecycle_status === 'purchase_order') {
      return {
        code: 'PURCHASE_AMEND_NOT_POSTED',
        message: 'التصحيح بالإلغاء وإعادة الإصدار للفواتير المرحلة فقط؛ المسودة تعدل مباشرة',
      };
    }
    return null;
  }

  async amendPurchase(
    purchaseId: number,
    body: AmendPurchaseDto,
    auth: AuthContext,
    idempotencyKey: string,
  ): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const reason = String(body?.reason || '').trim();
    if (!reason) {
      throw new AppError('سبب تصحيح فاتورة الشراء مطلوب', 'PURCHASE_AMEND_REASON_REQUIRED', 422);
    }
    if (!body?.replacement || !Array.isArray(body.replacement.items) || !body.replacement.items.length) {
      throw new AppError(
        'الفاتورة البديلة يجب أن تحتوي على صنف واحد على الأقل',
        'PURCHASE_AMEND_REPLACEMENT_REQUIRED',
        422,
      );
    }
    const replacementLifecycle = String(body.replacement.lifecycleStatus || '').trim();
    if (replacementLifecycle && replacementLifecycle !== 'posted') {
      throw new AppError(
        'الفاتورة البديلة في التصحيح تصدر مرحلة دائماً؛ لا يمكن إصدارها أمر شراء أو فاتورة GRN',
        'PURCHASE_AMEND_REPLACEMENT_LIFECYCLE',
        422,
      );
    }
    // The replacement is a fresh posted invoice: attachments stay on the
    // cancelled original, and the duplicate-bill fuzzy warning is
    // confirmed by the explicit amend act itself (the exact
    // supplier-invoice uniqueness check still blocks a real duplicate;
    // the cancelled original is excluded from it inside the transaction).
    const replacement: UpsertPurchaseDto = {
      ...body.replacement,
      lifecycleStatus: 'posted',
      attachments: undefined,
      confirmedDuplicateWarning: true,
      allowDuplicateOverride: undefined,
      duplicateOverrideReason: undefined,
      managerPin: undefined,
      editReason: undefined,
    };

    // Manager door once, before any reservation is burned.
    await this.deps.assertManagerApprovalForPurchaseChange(String(body.managerPin || '').trim(), auth);
    await this.deps.createService.validateCreatePayload(replacement, auth, { deferSupplierInvoiceNumberGate: true });

    const existingResult = await this.deps.idempotency.reserveOperation({
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      idempotencyKey,
      operationType: 'purchase_amend',
      requestHash: this.deps.idempotency.generateRequestHash({ purchaseId, reason, replacement }),
    });
    if (existingResult?.status === 'committed' && existingResult.responsePayload) {
      const cached = existingResult.responsePayload;
      const newPurchaseId = Number(cached.purchaseId || existingResult.documentId);
      if (!Number.isSafeInteger(newPurchaseId) || newPurchaseId <= 0) {
        throw new AppError('Committed purchase amend requires recovery', 'PURCHASE_AMEND_RECOVERY_REQUIRED', 422);
      }
      return this.deps.buildPurchaseMutationResponse(newPurchaseId, auth, {
        cancelledPurchaseId: Number(cached.cancelledPurchaseId || purchaseId),
        amendedFromPurchaseId: Number(cached.amendedFromPurchaseId || purchaseId),
      });
    }
    if (existingResult?.status === 'failed') {
      throw new AppError(
        existingResult.errorCode || 'Operation previously failed',
        'PURCHASE_AMEND_IDEMPOTENCY_FAILED',
        400,
      );
    }
    if (existingResult?.status === 'processing') {
      throw new AppError('Operation is currently processing, retry later', 'PURCHASE_AMEND_PROCESSING', 409);
    }
    if (existingResult?.status === 'recovery_required') {
      throw new AppError('Operation requires manual recovery', 'PURCHASE_AMEND_RECOVERY_REQUIRED', 422);
    }

    try {
      const created = await this.deps.tx.runInTransaction(this.deps.db, async (trx) => {
        const original = await trx
          .selectFrom('purchases')
          .selectAll()
          .where('id', '=', purchaseId)
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .forUpdate()
          .executeTakeFirst();
        if (!original) throw new AppError('Purchase not found', 'PURCHASE_NOT_FOUND', 404);
        const shapeBlock = this.assessAmendableShape(original as unknown as Record<string, unknown>);
        if (shapeBlock) throw new AppError(shapeBlock.message, shapeBlock.code, 422);

        // Supplier-invoice-number gate with the documented legacy
        // exception: a replacement that still has no number is allowed
        // ONLY when the original itself had no number, same supplier,
        // same payment type — correcting a legacy invoice must not be
        // trapped, but switching cash->credit or changing supplier
        // without a number is a new payable and gates normally. The
        // exception is recorded in the combined audit row below.
        const originalInvoiceNo = normalizeBillNumber(
          (original as unknown as Record<string, unknown>).supplier_invoice_no as string | null,
        );
        const replacementInvoiceNo = normalizeBillNumber(replacement.supplierInvoiceNo);
        const legacyNoNumberException =
          !replacementInvoiceNo &&
          !originalInvoiceNo &&
          Number(replacement.supplierId) === Number(original.supplier_id) &&
          (replacement.paymentType === 'credit') === (original.payment_type === 'credit');
        if (!legacyNoNumberException) {
          assertSupplierInvoiceNumberGate({
            paymentType: replacement.paymentType === 'credit' ? 'credit' : 'cash',
            lifecycleStatus: 'posted',
            supplierInvoiceNo: replacement.supplierInvoiceNo,
            confirmedNoSupplierInvoiceNo: replacement.confirmedNoSupplierInvoiceNo,
          });
        }

        // Where the original cash returns is where the replacement pays
        // from (same open drawer / main treasury), resolved and locked
        // before the cancel core moves stock. Credit originals and a
        // replacement switching to credit need no leg.
        let restoreCashLeg: PurchaseCashLeg | null = null;
        const replacementPaysCash = replacement.paymentType !== 'credit';
        if (original.payment_type !== 'credit' && replacementPaysCash) {
          const requested = replacement.cashSource;
          const originalSource = (original as unknown as Record<string, unknown>).cash_source;
          if (!requested || requested === originalSource) {
            restoreCashLeg = await resolvePurchaseCashRestore(trx, auth, original);
          }
        }

        // Guards run inside the cancel core, upfront before mutations;
        // a blocked amend therefore cancels nothing.
        await this.deps.cancelService.cancelPurchaseInTransaction(trx, purchaseId, reason, auth, {
          skipAudit: true,
          guardMode: 'amend',
        });
        const result = await this.deps.createService.createPurchaseInTransaction(trx, replacement, auth, {
          amendedFromPurchaseId: purchaseId,
          restoreCashLeg,
          skipAudit: true,
          onBeforeCommit: async (innerTrx, createdResult) => {
            await this.deps.idempotency.commitOperation(
              innerTrx,
              {
                tenantId: scope.tenantId,
                accountId: scope.accountId,
                idempotencyKey,
                operationType: 'purchase_amend',
              },
              {
                purchaseId: createdResult.purchaseId,
                cancelledPurchaseId: purchaseId,
                amendedFromPurchaseId: purchaseId,
              },
              String(createdResult.purchaseId),
            );
          },
        });
        const noInvoiceAuditNote =
          !replacementInvoiceNo && replacement.confirmedNoSupplierInvoiceNo === true
            ? ` — شراء ${replacement.paymentType === 'credit' ? 'آجل' : 'نقدي'} بدون فاتورة مورد بتأكيد صريح`
            : '';
        await this.deps.audit.logWithExecutor(
          trx,
          'تصحيح فاتورة شراء (إلغاء وإعادة إصدار)',
          `تم تصحيح فاتورة شراء #${purchaseId} بإلغائها وإصدار فاتورة جديدة #${result.purchaseId} بواسطة ${auth.username}؛ السبب: ${reason}${legacyNoNumberException ? ' — استثناء فاتورة قديمة بدون رقم فاتورة مورد (نفس المورد ونفس نوع الدفع)' : ''}${noInvoiceAuditNote}`,
          auth,
        );
        return result;
      });

      return this.deps.buildPurchaseMutationResponse(created.purchaseId, auth, {
        cancelledPurchaseId: purchaseId,
        amendedFromPurchaseId: purchaseId,
        repricingInsights: created.repricingInsights,
      });
    } catch (error: any) {
      // Mirror createPurchase: known refusals are recorded failed (the
      // transaction rolled back, the original is still posted);
      // unknown/5xx outcomes go to recovery_required, never auto-failed.
      const isKnownError = error instanceof AppError && error.statusCode < 500;
      if (isKnownError) {
        await this.deps.idempotency
          .recordFailure(
            { tenantId: scope.tenantId, accountId: scope.accountId, idempotencyKey, operationType: 'purchase_amend' },
            error.code || 'PURCHASE_AMEND_FAILED',
          )
          .catch(() => undefined);
      } else {
        await this.deps.db
          .updateTable('operation_executions')
          .set({ status: 'recovery_required', updated_at: sql`CURRENT_TIMESTAMP` })
          .where('tenant_id', '=', scope.tenantId)
          .where('account_id', '=', scope.accountId)
          .where('idempotency_key', '=', idempotencyKey)
          .where('operation_type', '=', 'purchase_amend')
          .where('status', '=', 'processing')
          .where('document_id', 'is', null)
          .execute()
          .catch(() => undefined);
      }
      throw error;
    }
  }
}

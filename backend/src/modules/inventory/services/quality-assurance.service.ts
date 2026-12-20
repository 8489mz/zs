import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { insertBatchRow, updateBatchRow } from '../../../common/utils/batch-ledger-writer';
import { randomUUID } from 'node:crypto';
import { Kysely, sql } from 'kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { assertTenantOwnsIds } from '../../../core/tenant/assert-tenant-owns-ids';
import { formatDailyDocumentNumber } from '../../../common/utils/document-number.util';
import { nextTenantSequence } from '../../../common/utils/daily-sequence.util';
import { getTenantTimezone } from '../../../common/utils/tenant-timezone.util';
import {
  CreateQCPointDto,
  CreateQCInspectionDto,
  CreateNCRDto,
  UpdateNCRStatusDto,
} from '../dto/quality-assurance.dto';
import {
  calculateQualityAcceptanceRate,
  evaluateInspectionResult,
  shouldTriggerNCR,
  suggestNCRSeverity,
} from '../engines/quality-control.engine';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits } from '../../accounting/engines/money-minor-units.engine';
import { recordStockRelocation } from '../../../common/utils/stock-movement-writer';

@Injectable()
export class QualityAssuranceService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  private assertAccess(auth: AuthContext): void {
    if (
      auth.role === 'super_admin' ||
      auth.role === 'admin' ||
      auth.permissions.includes('inventory') ||
      auth.permissions.includes('manufacturing') ||
      auth.permissions.includes('purchases')
    ) {
      return;
    }
    throw new ForbiddenException('Missing required quality control permissions');
  }

  /**
   * 1. Quality Control Points Management
   */
  async createQCPoint(auth: AuthContext, dto: CreateQCPointDto): Promise<any> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;

    await assertTenantOwnsIds(this.db, tenantId, [{ table: 'products', ids: [dto.productId] }]);

    const id = `qcp_${randomUUID()}`;

    await this.db
      .insertInto('quality_control_points')
      .values({
        id,
        tenant_id: tenantId,
        name: dto.name,
        product_id: dto.productId || null,
        trigger_stage: dto.triggerStage,
        test_type: dto.testType,
        norm_measure_min: dto.normMeasureMin !== undefined ? dto.normMeasureMin : null,
        norm_measure_max: dto.normMeasureMax !== undefined ? dto.normMeasureMax : null,
        measure_unit: dto.measureUnit || null,
        instructions: dto.instructions || null,
        is_mandatory: dto.isMandatory !== false,
        created_at: new Date(),
      })
      .execute();

    return { success: true, id };
  }

  async getQCPoints(auth: AuthContext, params?: { triggerStage?: string; productId?: number }): Promise<any[]> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;

    let query = this.db
      .selectFrom('quality_control_points as qcp')
      .leftJoin('products as p', (join) =>
        join.onRef('p.id', '=', 'qcp.product_id').onRef('p.tenant_id', '=', 'qcp.tenant_id'),
      )
      .select([
        'qcp.id',
        'qcp.name',
        'qcp.product_id',
        'p.name as product_name',
        'qcp.trigger_stage',
        'qcp.test_type',
        'qcp.norm_measure_min',
        'qcp.norm_measure_max',
        'qcp.measure_unit',
        'qcp.instructions',
        'qcp.is_mandatory',
        'qcp.created_at',
      ])
      .where('qcp.tenant_id', '=', tenantId);

    if (params?.triggerStage && params.triggerStage !== 'all') {
      query = query.where('qcp.trigger_stage', '=', params.triggerStage);
    }
    if (params?.productId) {
      query = query.where((eb: any) =>
        eb.or([eb('qcp.product_id', '=', params.productId), eb('qcp.product_id', 'is', null)]),
      );
    }

    return query.orderBy('qcp.created_at', 'desc').execute();
  }

  /**
   * 2. Quality Inspections & Checks Execution
   */
  async recordInspection(auth: AuthContext, dto: CreateQCInspectionDto): Promise<any> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;

    // P1-25: an inspection cannot accept (or reject) more than it
    // inspected — accepted > inspected previously flowed straight
    // into the quarantine release quantity.
    const inspectedQty = Number(dto.inspectedQty);
    const acceptedQty = Number(dto.acceptedQty);
    const rejectedQty = Number(dto.rejectedQty);
    if (
      !Number.isFinite(inspectedQty) ||
      inspectedQty <= 0 ||
      !Number.isFinite(acceptedQty) ||
      acceptedQty < 0 ||
      !Number.isFinite(rejectedQty) ||
      rejectedQty < 0 ||
      acceptedQty > inspectedQty ||
      rejectedQty > inspectedQty
    ) {
      throw new BadRequestException(
        `كميات الفحص غير صالحة: المفحوص ${dto.inspectedQty}، المقبول ${dto.acceptedQty}، المرفوض ${dto.rejectedQty} — لا يمكن قبول أو رفض أكثر مما تم فحصه`,
      );
    }

    await assertTenantOwnsIds(this.db, tenantId, [
      { table: 'products', ids: [dto.productId] },
      { table: 'quality_control_points', ids: [dto.pointId] },
    ]);

    // Fetch QC Point if provided to evaluate against criteria
    let criteria = {
      testType: 'pass_fail' as any,
      normMeasureMin: null,
      normMeasureMax: null,
    };

    if (dto.pointId) {
      const point = await (this.db as any)
        .selectFrom('quality_control_points')
        .selectAll()
        .where('id', '=', dto.pointId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();

      if (point) {
        criteria = {
          testType: point.test_type,
          normMeasureMin: point.norm_measure_min,
          normMeasureMax: point.norm_measure_max,
        };
      }
    }

    const evalResult = evaluateInspectionResult(criteria, {
      testType: criteria.testType,
      passed: dto.passed,
      measuredValue: dto.measuredValue,
      inspectedQty: dto.inspectedQty,
      acceptedQty: dto.acceptedQty,
      rejectedQty: dto.rejectedQty,
    });

    const inspectionId = `qci_${randomUUID()}`;
    let autoNcrNumber: string | null = null;
    let releasedQty = 0;

    await this.db.transaction().execute(async (trx: any) => {
      await trx
        .insertInto('quality_inspections')
        .values({
          id: inspectionId,
          tenant_id: tenantId,
          point_id: dto.pointId || null,
          reference_doc_type: dto.referenceDocType,
          reference_doc_id: dto.referenceDocId,
          product_id: dto.productId,
          inspected_qty: dto.inspectedQty,
          accepted_qty: dto.acceptedQty,
          rejected_qty: dto.rejectedQty,
          measured_value: dto.measuredValue || null,
          status: evalResult.status,
          inspector_id: String(auth.userId),
          notes: dto.notes ? `${dto.notes} | ${evalResult.reason || ''}` : evalResult.reason || null,
          created_at: new Date(),
        })
        .execute();

      // INV-GRN-REAL-QUARANTINE: a passed (or conditionally passed)
      // goods-receipt inspection releases the QA-approved quantity
      // out of quarantine into the receipt's own warehouse, in this
      // same transaction — the inspection and the release commit
      // together or not at all. A failed inspection releases nothing:
      // the rejected quantity stays quarantined for disposition
      // (scrap / return to vendor). P1-25: a goods-receipt reference
      // that resolves to no quarantined line now THROWS instead of
      // silently recording an inspection that released nothing —
      // the inspector named a receipt, so an unresolved reference
      // is a wrong receipt/product, not a no-op. Other inspection
      // types (work orders, deliveries, ad-hoc) are unchanged.
      if (dto.referenceDocType === 'goods_receipt' && evalResult.status !== 'failed' && Number(dto.acceptedQty) > 0) {
        releasedQty = await this.releaseQuarantinedReceipt(trx, tenantId, scope.accountId, Number(auth.userId), dto);
      }

      // Trigger NCR if inspection failed or rejected > 0
      if (shouldTriggerNCR(evalResult.status, dto.rejectedQty) && dto.autoCreateNcrOnFail !== false) {
        const countRes = await trx
          .selectFrom('quality_non_conformance_reports')
          .select(sql<number>`COUNT(*)`.as('count'))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();

        const seq = await nextTenantSequence(
          trx,
          tenantId,
          'quality_non_conformance_reports:NCR',
          Number(countRes?.count || 0),
        );
        autoNcrNumber = formatDailyDocumentNumber('NCR', seq, new Date(), 4, await getTenantTimezone(trx, tenantId));

        const severity = suggestNCRSeverity(dto.rejectedQty, dto.inspectedQty);

        await trx
          .insertInto('quality_non_conformance_reports')
          .values({
            id: `ncr_${randomUUID()}`,
            tenant_id: tenantId,
            ncr_number: autoNcrNumber,
            inspection_id: inspectionId,
            product_id: dto.productId,
            defect_description: evalResult.reason || 'فشل فحص الجودة وتجاوز معايير التسامح',
            severity,
            disposition_action: 'quarantine_scrap',
            status: 'open',
            assigned_to: String(auth.userId),
            created_at: new Date(),
            updated_at: new Date(),
          })
          .execute();
      }
    });

    return {
      success: true,
      inspectionId,
      status: evalResult.status,
      reason: evalResult.reason,
      autoNcrNumber,
      releasedQty,
    };
  }

  /**
   * INV-GRN-REAL-QUARANTINE + P1-25: release the QA-approved
   * quantity of a quarantined receipt line into the receipt's own
   * warehouse, capped by what has NOT already been released.
   *
   * The inspector types the receipt number in the modal (or the GRN
   * line id), so the reference resolves two ways: a numeric line id,
   * or a goods_receipt_notes doc_no. An unresolved reference throws
   * (P1-25) — recording a passed inspection that released nothing
   * hid wrong-receipt/wrong-product mistakes.
   *
   * Fail-closed, in the caller's transaction, all validated BEFORE
   * any stock moves: GRN lines are locked FOR UPDATE (two concurrent
   * inspections serialise on them), the GRN must be posted, the
   * source must really be a quarantine location, the target must be
   * an active sellable warehouse, and the release is capped per line
   * at accepted_qty - quarantine_released_qty (migration 0363),
   * incremented in this same transaction — a repeat inspection can
   * no longer release (steal) the same quantity twice. A line with
   * a batch_number moves its batch quantity quarantine -> target in
   * the same transaction and fails closed when the batch row is
   * missing or short. No journal posts here: the GRN receipt already
   * posted Dr 1140 / Cr 2125 for the full accepted value, and the
   * move is location only, so both legs reuse the classified
   * location-only transfer types with reason 'quarantine_release'.
   * Returns the total released quantity.
   */
  private async releaseQuarantinedReceipt(
    trx: any,
    tenantId: string,
    accountId: string,
    userId: number,
    dto: CreateQCInspectionDto,
  ): Promise<number> {
    const reference = String(dto.referenceDocId || '').trim();
    if (!reference) {
      throw new BadRequestException(
        'فحص إذن الاستلام يتطلب رقم إذن الاستلام أو رقم سطر الحجر للإفراج عن الكمية المحجوزة.',
      );
    }
    const productId = Number(dto.productId);
    const round4 = (value: number) => Number(value.toFixed(4));

    // Resolve + lock the quarantined lines. Lock order: GRN header,
    // then its lines, then product/batches/stock below — the same
    // header-first order postGoodsReceipt uses.
    let lines: any[] = [];
    if (/^\d+$/.test(reference)) {
      lines = await trx
        .selectFrom('goods_receipt_lines')
        .selectAll()
        .where('id', '=', Number(reference))
        .where('tenant_id', '=', tenantId)
        .where('product_id', '=', productId)
        .where('quarantine_location_id', 'is not', null)
        .forUpdate()
        .execute();
    }
    if (lines.length === 0) {
      const grn = await trx
        .selectFrom('goods_receipt_notes')
        .select('id')
        .where('doc_no', '=', reference)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!grn) {
        throw new NotFoundException(`إذن الاستلام "${reference}" غير موجود؛ تعذر إفراج أي كمية محجوزة لهذا الفحص.`);
      }
      lines = await trx
        .selectFrom('goods_receipt_lines')
        .selectAll()
        .where('grn_id', '=', Number(grn.id))
        .where('tenant_id', '=', tenantId)
        .where('product_id', '=', productId)
        .where('quarantine_location_id', 'is not', null)
        .orderBy('id', 'asc')
        .forUpdate()
        .execute();
    }
    if (lines.length === 0) {
      throw new NotFoundException(
        `لا توجد سطور حجر صحي للصنف رقم ${productId} في إذن الاستلام "${reference}"؛ تعذر إفراج الكمية المقبولة.`,
      );
    }

    // Phase 1: validate everything and plan the per-line releases
    // before moving a single unit.
    const requested = Number(dto.acceptedQty);
    const totalReleasable = round4(
      lines.reduce(
        (sum, line) => sum + Math.max(0, Number(line.accepted_qty || 0) - Number(line.quarantine_released_qty || 0)),
        0,
      ),
    );
    if (requested > totalReleasable + 0.00005) {
      throw new BadRequestException(
        `الكمية المقبولة في الفحص (${dto.acceptedQty}) تتجاوز المتبقي المحجوز صحياً لهذا الصنف (${totalReleasable}) بعد خصم ما أُفرج عنه سابقاً؛ لا يمكن إفراج نفس الكمية مرتين.`,
      );
    }

    type ReleasePlan = {
      line: any;
      releaseQty: number;
      grn: any;
      quarantineLocation: any;
      targetLocation: any;
    };
    const plans: ReleasePlan[] = [];
    let remaining = requested;
    for (const line of lines) {
      if (remaining <= 0) break;
      const releasable = round4(
        Math.max(0, Number(line.accepted_qty || 0) - Number(line.quarantine_released_qty || 0)),
      );
      const releaseQty = Math.min(remaining, releasable);
      if (releaseQty <= 0) continue;
      const quarantineLocationId = Number(line.quarantine_location_id);
      const grn = await trx
        .selectFrom('goods_receipt_notes')
        .select(['id', 'doc_no', 'location_id', 'status'])
        .where('id', '=', Number(line.grn_id))
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!grn) throw new NotFoundException(`إذن الاستلام المرتبط بسطر الحجر رقم ${line.id} غير موجود.`);
      if (String(grn.status || '') !== 'posted') {
        throw new BadRequestException(
          `إذن الاستلام ${grn.doc_no} غير مرحّل (الحالة: ${grn.status})؛ لا يمكن الإفراج عن كمية محجوزة قبل ترحيل الاستلام.`,
        );
      }
      const targetLocationId = Number(grn.location_id);
      const quarantineLocation = await trx
        .selectFrom('stock_locations')
        .select(['id', 'branch_id', 'location_type', 'is_active'])
        .where('id', '=', quarantineLocationId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!quarantineLocation)
        throw new NotFoundException(`مكان الحجر رقم ${quarantineLocationId} غير موجود؛ تعذر إفراج الكمية المحجوزة.`);
      if (String(quarantineLocation.location_type || '') !== 'quarantine') {
        throw new BadRequestException(
          `مكان مصدر سطر الحجر رقم ${line.id} ليس مخزن حجر صحي (النوع: ${quarantineLocation.location_type})؛ أوقف الإفراج قبل نقل مخزون عادي باسم الحجر.`,
        );
      }
      const targetLocation = await trx
        .selectFrom('stock_locations')
        .select(['id', 'branch_id', 'location_type', 'is_active'])
        .where('id', '=', targetLocationId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (!targetLocation)
        throw new NotFoundException(
          `مخزن الاستلام المستهدف رقم ${targetLocationId} غير موجود؛ تعذر إفراج الكمية المحجوزة.`,
        );
      if (
        targetLocation.is_active === false ||
        ['damaged', 'in_transit', 'quarantine', 'van_stock'].includes(String(targetLocation.location_type || ''))
      ) {
        throw new BadRequestException(
          `مخزن الاستلام المستهدف رقم ${targetLocationId} غير نشط أو غير قابل للبيع (النوع: ${targetLocation.location_type})؛ لا يمكن إفراج الكمية المحجوزة إليه.`,
        );
      }
      if (targetLocationId === quarantineLocationId) {
        throw new BadRequestException('مخزن الاستلام المستهدف هو نفسه مكان الحجر؛ لا يوجد إفراج فعلي.');
      }
      plans.push({ line, releaseQty, grn, quarantineLocation, targetLocation });
      remaining = round4(remaining - releaseQty);
    }
    if (remaining > 0 || plans.length === 0) {
      throw new BadRequestException(
        `الكمية المقبولة في الفحص (${dto.acceptedQty}) تتجاوز المتبقي المحجوز صحياً لهذا الصنف (${totalReleasable})؛ راجع سطور الحجر قبل الاعتماد.`,
      );
    }

    // Canonical stock lock order: product before location stock and
    // batches (the relocation writer re-locks in its own order).
    await trx
      .selectFrom('products')
      .select('id')
      .where('id', '=', productId)
      .where('tenant_id', '=', tenantId)
      .forUpdate()
      .executeTakeFirst();

    // Phase 1 A9 (INV-PHASE1-A9-REMAINING-WRITER): book digits resolve
    // once per release for the row-writer's per-leg total.
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, tenantId));
    let releasedTotal = 0;
    for (const plan of plans) {
      const { line, releaseQty, grn, quarantineLocation, targetLocation } = plan;
      const quarantineLocationId = Number(line.quarantine_location_id);
      const targetLocationId = Number(grn.location_id);

      // Batch quantity moves with the release, fail-closed: a line
      // that names a batch must find that batch at quarantine with
      // enough quantity, in the ledger its product belongs to
      // (drug-linked -> pharmacy_batches, else inventory_batches,
      // the same routing postGoodsReceipt uses).
      const batchNumber = String(line.batch_number || '').trim();
      if (batchNumber) {
        await this.moveQuarantineBatch(trx, {
          tenantId,
          accountId,
          productId,
          batchNumber,
          releaseQty,
          fromLocationId: quarantineLocationId,
          toLocationId: targetLocationId,
          lineId: Number(line.id),
        });
      }

      const fromBranchId = quarantineLocation.branch_id != null ? Number(quarantineLocation.branch_id) : null;
      const toBranchId = targetLocation.branch_id != null ? Number(targetLocation.branch_id) : null;
      const unitCost = line.landed_unit_cost != null ? Number(line.landed_unit_cost) : Number(line.unit_cost || 0);
      // Phase 1 A9: relocation mode — one ledger move, two rows
      // (transfer_send / transfer_receive, reason
      // 'quarantine_release'); the writer computes
      // roundMoney(releaseQty * unitCost, moneyDigits) per leg.
      await recordStockRelocation(trx, {
        productId,
        qty: releaseQty,
        fromBranchId,
        fromLocationId: quarantineLocationId,
        toBranchId,
        toLocationId: targetLocationId,
        tenantId,
        accountId,
        referenceType: 'goods_receipt',
        referenceId: Number(grn.id),
        reason: 'quarantine_release',
        note: `إفراج حجر صحي من إذن الاستلام ${grn.doc_no} — سطر ${line.id}`,
        unitCost,
        moneyDigits,
        createdBy: userId,
      });

      // The cap memory, incremented in this transaction under the
      // line lock; the WHERE re-asserts the cap at the database.
      const updated = await trx
        .updateTable('goods_receipt_lines')
        .set({
          quarantine_released_qty: sql`quarantine_released_qty + ${releaseQty}`,
        })
        .where('id', '=', Number(line.id))
        .where('tenant_id', '=', tenantId)
        .where(sql<boolean>`quarantine_released_qty + ${releaseQty} <= accepted_qty`)
        .returning('id')
        .execute();
      if (updated.length !== 1) {
        throw new BadRequestException(
          `تعذر تسجيل إفراج سطر الحجر رقم ${line.id} لأن الكمية تتجاوز المقبول في السطر؛ أُلغي الإفراج بالكامل.`,
        );
      }
      releasedTotal = round4(releasedTotal + releaseQty);
    }
    return releasedTotal;
  }

  /**
   * Move batch quantity quarantine -> target for one release line.
   * Source rows are locked and summed (duplicate batch rows at one
   * location are deducted in id order); a missing or short batch
   * throws, rolling back the whole inspection. The target merges
   * into an existing same-batch/same-expiry row or inserts a copy
   * of the source row's identity at the target location.
   */
  private async moveQuarantineBatch(
    trx: any,
    args: {
      tenantId: string;
      accountId: string;
      productId: number;
      batchNumber: string;
      releaseQty: number;
      fromLocationId: number;
      toLocationId: number;
      lineId: number;
    },
  ): Promise<void> {
    const drug = await trx
      .selectFrom('pharmacy_drugs')
      .select('id')
      .where('tenant_id', '=', args.tenantId)
      .where('product_id', '=', args.productId)
      .executeTakeFirst();
    const table = drug ? 'pharmacy_batches' : 'inventory_batches';
    const sourceRows = await trx
      .selectFrom(table)
      .selectAll()
      .where('tenant_id', '=', args.tenantId)
      .where('product_id', '=', args.productId)
      .where('batch_number', '=', args.batchNumber)
      .where('location_id', '=', args.fromLocationId)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();
    const available = sourceRows.reduce((sum: number, row: any) => sum + Number(row.quantity || 0), 0);
    if (sourceRows.length === 0 || available + 0.00005 < args.releaseQty) {
      throw new BadRequestException(
        `تشغيلة "${args.batchNumber}" لسطر الحجر رقم ${args.lineId} غير موجودة في مكان الحجر بكمية كافية (المتاح ${available}، المطلوب إفراجه ${args.releaseQty})؛ أُلغي الإفراج بالكامل.`,
      );
    }

    let remaining = args.releaseQty;
    for (const row of sourceRows) {
      if (remaining <= 0) break;
      const deduct = Math.min(remaining, Number(row.quantity || 0));
      if (deduct <= 0) continue;
      await updateBatchRow(trx, table, args.tenantId, Number(row.id), {
        quantity: Number((Number(row.quantity || 0) - deduct).toFixed(3)),
        updated_at: sql`NOW()`,
      });
      remaining = Number((remaining - deduct).toFixed(4));
    }

    const source = sourceRows[0];
    const sourceExpiry = source.expiry_date ? String(source.expiry_date).slice(0, 10) : null;
    const targetRows = await trx
      .selectFrom(table)
      .selectAll()
      .where('tenant_id', '=', args.tenantId)
      .where('product_id', '=', args.productId)
      .where('batch_number', '=', args.batchNumber)
      .where('location_id', '=', args.toLocationId)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();
    const mergeTarget = targetRows.find(
      (row: any) => (row.expiry_date ? String(row.expiry_date).slice(0, 10) : null) === sourceExpiry,
    );
    if (mergeTarget) {
      await updateBatchRow(trx, table, args.tenantId, Number(mergeTarget.id), {
        quantity: Number((Number(mergeTarget.quantity || 0) + args.releaseQty).toFixed(3)),
        status: 'active',
        updated_at: sql`NOW()`,
      });
      return;
    }
    const insertRow: Record<string, any> = {
      tenant_id: args.tenantId,
      account_id: source.account_id || args.accountId,
      product_id: args.productId,
      batch_number: args.batchNumber,
      expiry_date: source.expiry_date ?? null,
      quantity: args.releaseQty,
      unit_cost: source.unit_cost ?? 0,
      location_id: args.toLocationId,
      supplier_name: source.supplier_name ?? null,
      status: 'active',
      notes: source.notes ?? null,
    };
    if (drug) insertRow.drug_id = source.drug_id ?? drug.id;
    await insertBatchRow(trx, table, insertRow);
  }

  async getInspections(auth: AuthContext, params?: { status?: string; docType?: string }): Promise<any[]> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;

    let query = (this.db as any)
      .selectFrom('quality_inspections as qi')
      .innerJoin('products as p', (join: any) =>
        join.onRef('p.id', '=', 'qi.product_id').onRef('p.tenant_id', '=', 'qi.tenant_id'),
      )
      .leftJoin('quality_control_points as qcp', (join: any) =>
        join.onRef('qcp.id', '=', 'qi.point_id').onRef('qcp.tenant_id', '=', 'qi.tenant_id'),
      )
      .select([
        'qi.id',
        'qi.point_id',
        'qcp.name as point_name',
        'qi.reference_doc_type',
        'qi.reference_doc_id',
        'qi.product_id',
        'p.name as product_name',
        'p.code as product_code',
        'qi.inspected_qty',
        'qi.accepted_qty',
        'qi.rejected_qty',
        'qi.measured_value',
        'qi.status',
        'qi.notes',
        'qi.created_at',
      ])
      .where('qi.tenant_id', '=', tenantId);

    if (params?.status && params.status !== 'all') {
      query = query.where('qi.status', '=', params.status);
    }
    if (params?.docType && params.docType !== 'all') {
      query = query.where('qi.reference_doc_type', '=', params.docType);
    }

    return query.orderBy('qi.created_at', 'desc').execute();
  }

  /**
   * 3. Non-Conformance Reports (NCR) Management
   */
  async createNCR(auth: AuthContext, dto: CreateNCRDto): Promise<any> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;

    const countRes = await this.db
      .selectFrom('quality_non_conformance_reports')
      .select(sql<number>`COUNT(*)`.as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();

    await assertTenantOwnsIds(this.db, tenantId, [
      { table: 'products', ids: [dto.productId] },
      { table: 'quality_inspections', ids: [dto.inspectionId] },
    ]);

    const seq = await nextTenantSequence(
      this.db,
      tenantId,
      'quality_non_conformance_reports:NCR',
      Number(countRes?.count || 0),
    );
    const ncrNumber = formatDailyDocumentNumber('NCR', seq, new Date(), 4, await getTenantTimezone(this.db, tenantId));
    const id = `ncr_${randomUUID()}`;

    await this.db
      .insertInto('quality_non_conformance_reports')
      .values({
        id,
        tenant_id: tenantId,
        ncr_number: ncrNumber,
        inspection_id: dto.inspectionId || null,
        product_id: dto.productId,
        defect_description: dto.defectDescription,
        severity: dto.severity,
        root_cause: dto.rootCause || null,
        disposition_action: dto.dispositionAction,
        status: 'open',
        assigned_to: dto.assignedTo || String(auth.userId),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();

    return { success: true, id, ncrNumber };
  }

  async getNCRs(auth: AuthContext, params?: { status?: string; severity?: string }): Promise<any[]> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;

    let query = (this.db as any)
      .selectFrom('quality_non_conformance_reports as ncr')
      .innerJoin('products as p', (join: any) =>
        join.onRef('p.id', '=', 'ncr.product_id').onRef('p.tenant_id', '=', 'ncr.tenant_id'),
      )
      .select([
        'ncr.id',
        'ncr.ncr_number',
        'ncr.inspection_id',
        'ncr.product_id',
        'p.name as product_name',
        'p.code as product_code',
        'ncr.defect_description',
        'ncr.severity',
        'ncr.root_cause',
        'ncr.disposition_action',
        'ncr.status',
        'ncr.resolution_notes',
        'ncr.assigned_to',
        'ncr.closed_at',
        'ncr.created_at',
      ])
      .where('ncr.tenant_id', '=', tenantId);

    if (params?.status && params.status !== 'all') {
      query = query.where('ncr.status', '=', params.status);
    }
    if (params?.severity && params.severity !== 'all') {
      query = query.where('ncr.severity', '=', params.severity);
    }

    return query.orderBy('ncr.created_at', 'desc').execute();
  }

  async updateNCRStatus(auth: AuthContext, id: string, dto: UpdateNCRStatusDto): Promise<{ success: boolean }> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);

    const updates: any = {
      status: dto.status,
      updated_at: new Date(),
    };
    if (dto.resolutionNotes) {
      updates.resolution_notes = dto.resolutionNotes;
    }
    if (dto.status === 'closed' || dto.status === 'resolved') {
      updates.closed_at = new Date();
    }

    await this.db
      .updateTable('quality_non_conformance_reports')
      .set(updates)
      .where('id', '=', id)
      .where('tenant_id', '=', scope.tenantId)
      .execute();

    return { success: true };
  }

  /**
   * 4. Overall Quality Summary & KPIs
   */
  async getQualitySummary(auth: AuthContext): Promise<any> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;

    const inspections = await (this.db as any)
      .selectFrom('quality_inspections')
      .select(['inspected_qty', 'accepted_qty', 'rejected_qty', 'status'])
      .where('tenant_id', '=', tenantId)
      .execute();

    const rates = calculateQualityAcceptanceRate(inspections);

    const ncrs = await this.db
      .selectFrom('quality_non_conformance_reports')
      .select(['id', 'status', 'severity'])
      .where('tenant_id', '=', tenantId)
      .execute();

    const openNCRs = ncrs.filter((n: any) => n.status === 'open' || n.status === 'investigating').length;
    const criticalDefects = ncrs.filter((n: any) => n.severity === 'critical').length;

    return {
      rates,
      totalInspections: inspections.length,
      openNCRs,
      criticalDefects,
    };
  }
}

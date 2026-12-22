import { Inject, Injectable, BadRequestException, Logger } from '@nestjs/common';
import { Kysely, sql, type UpdateObject } from 'kysely';
import { KYSELY_DB } from '../../../../database/database.constants';
import { Database } from '../../../../database/database.types';
import { EtaAuthService } from '../eta-auth/eta-auth.service';
import { EtaSerializerService } from '../eta-serializer/eta-serializer.service';
import { TaxSettingsService } from '../tax-settings/tax-settings.service';
import { safeFetch } from '../../../../common/utils/safe-fetch.util';
import { boundedPage } from '../../../../common/utils/bounded-page';

@Injectable()
export class EtaSubmissionService {
  private readonly logger = new Logger(EtaSubmissionService.name);

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly etaAuthService: EtaAuthService,
    private readonly etaSerializer: EtaSerializerService,
    private readonly taxSettings: TaxSettingsService,
  ) {}

  async getPendingInvoices(tenantId: string, pagination?: { page?: unknown; pageSize?: unknown }) {
    // Prompt 9: mandatory bounded page (max 200) — never the whole queue.
    const { pageSize, offset } = boundedPage(pagination?.page, pagination?.pageSize, 200, 200);
    const sales = await this.db
      .selectFrom('sales')
      .where('tenant_id', '=', tenantId)
      .where('eta_status', 'in', ['pending', 'failed'])
      .select(['id', 'doc_no', 'created_at', 'total', 'eta_status', 'customer_name'])
      .orderBy('created_at', 'desc')
      .limit(pageSize)
      .offset(offset)
      .execute();

    return sales;
  }

  /**
   * Liquidation 2 [A2]: the single sales write site for ETA status
   * transitions. Every transition is conditional — claim from the
   * exact prior status, final/restore only while this attempt still
   * owns the 'submitting' claim — and tenant-scoped in-chain.
   */
  private async updateEtaSale(
    tenantId: string,
    saleId: number | null,
    set: UpdateObject<Database, 'sales'>,
    opts: {
      executor?: Kysely<Database>;
      onlySubmitting?: boolean;
      notInStatuses?: string[];
      fromStatus?: string | null;
      etaUuid?: string;
      etaUuidNull?: boolean;
    } = {},
  ): Promise<number> {
    let query = (opts.executor ?? this.db).updateTable('sales').set(set).where('tenant_id', '=', tenantId);
    if (saleId != null) query = query.where('id', '=', saleId);
    if (opts.onlySubmitting) query = query.where('eta_status', '=', 'submitting');
    // Defence in depth beside the claim CAS: a final ETA status is
    // never flipped by a duplicate attempt, a restore, or a poll.
    if (opts.notInStatuses?.length) query = query.where('eta_status', 'not in', opts.notInStatuses);
    if (opts.fromStatus !== undefined) {
      query =
        opts.fromStatus == null
          ? query.where('eta_status', 'is', null)
          : query.where('eta_status', '=', opts.fromStatus);
    }
    if (opts.etaUuid) query = query.where('eta_uuid', '=', opts.etaUuid);
    if (opts.etaUuidNull) query = query.where('eta_uuid', 'is', null);
    const result = await query.executeTakeFirst();
    return Number(result.numUpdatedRows || 0);
  }

  async submitInvoices(tenantId: string, invoiceIds: string[]) {
    if (!invoiceIds || invoiceIds.length === 0) {
      return { success: true, count: 0, message: 'لا توجد فواتير محددة للإرسال' };
    }

    const settings = await this.taxSettings.getSettings(tenantId, 'ETA_EGYPT');
    if (!settings || !settings.client_id || !settings.client_secret || !settings.is_active) {
      throw new BadRequestException('إعدادات مصلحة الضرائب المصرية غير مكتملة أو غير مفعلة لهذا الحساب');
    }

    // Get real ETA access token
    const token = await this.etaAuthService.getAccessToken(tenantId);
    if (!token) {
      throw new BadRequestException('تعذر الحصول على رمز دخول صالح من مصلحة الضرائب');
    }

    const baseUrl =
      settings.environment === 'production'
        ? 'https://api.invoicing.eta.gov.eg'
        : 'https://api.preprod.invoicing.eta.gov.eg';

    // Liquidation 2 [A2]: atomic claim. Ids are deduplicated and
    // sorted (one lock order, no self-deadlock on a repeated id),
    // then inside the check transaction each invoice is re-checked
    // under its row lock and claimed eta_status='submitting' from
    // its exact prior status, which is saved for restore. A fresh
    // 'submitting' claim refuses a second sender; a claim older
    // than five minutes is stale (its sender died) and reclaimable.
    // status/cancelled_at/updated_at read through to_jsonb so
    // hand-DDL harnesses without those columns still drive this path.
    const claimedIds = Array.from(new Set(invoiceIds.map((id) => Number(id)))).sort((a, b) => a - b);
    interface ClaimedInvoice {
      id: number;
      docNo: string | null;
      priorStatus: string | null;
    }
    const claimed: ClaimedInvoice[] = await this.db.transaction().execute(async (trx) => {
      const rows: ClaimedInvoice[] = [];
      for (const id of claimedIds) {
        const sale = await trx
          .selectFrom('sales')
          .select([
            'id',
            'doc_no',
            'eta_status',
            'eta_uuid',
            sql<string | null>`to_jsonb(sales)->>'status'`.as('doc_status'),
            sql<string | null>`to_jsonb(sales)->>'cancelled_at'`.as('cancelled_at_text'),
            sql<string | null>`to_jsonb(sales)->>'updated_at'`.as('updated_at_text'),
            sql<boolean>`to_jsonb(sales) ? 'updated_at'`.as('has_updated_at'),
          ])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirst();
        if (!sale) throw new BadRequestException(`الفاتورة رقم ${id} غير موجودة`);
        if (String(sale.doc_status || '') === 'cancelled' || sale.cancelled_at_text != null) {
          throw new BadRequestException(`الفاتورة رقم ${id} ملغية ولا يمكن إرسالها إلى مصلحة الضرائب`);
        }
        if (['valid', 'submitted', 'approved'].includes(String(sale.eta_status || '')) || sale.eta_uuid) {
          throw new BadRequestException(`الفاتورة رقم ${id} مرسلة/معتمدة بالفعل لدى مصلحة الضرائب ولا تُرسل مرة أخرى`);
        }
        const priorStatus = sale.eta_status ?? null;
        if (priorStatus === 'submitting') {
          const claimedAt = sale.updated_at_text ? Date.parse(sale.updated_at_text) : NaN;
          const stale = !Number.isFinite(claimedAt) || claimedAt < Date.now() - 5 * 60 * 1000;
          if (!stale) {
            throw new BadRequestException(
              `الفاتورة رقم ${id} قيد الإرسال بالفعل إلى مصلحة الضرائب؛ انتظر اكتمال المحاولة الحالية`,
            );
          }
        }
        const updated = await this.updateEtaSale(
          tenantId,
          id,
          sale.has_updated_at ? { eta_status: 'submitting', updated_at: sql`NOW()` } : { eta_status: 'submitting' },
          { executor: trx, fromStatus: priorStatus },
        );
        if (updated !== 1) {
          throw new BadRequestException(
            `الفاتورة رقم ${id} قيد الإرسال بالفعل إلى مصلحة الضرائب؛ انتظر اكتمال المحاولة الحالية`,
          );
        }
        rows.push({
          id,
          docNo: sale.doc_no ?? null,
          // A reclaimed stale claim restores to pending, never back
          // into a fresh-looking 'submitting' that hides the invoice
          // from the pending queue for another five minutes.
          priorStatus: priorStatus === 'submitting' ? 'pending' : priorStatus,
        });
      }
      return rows;
    });
    const restoreClaimed = async (rows: ClaimedInvoice[]): Promise<void> => {
      for (const row of rows) {
        await this.updateEtaSale(
          tenantId,
          row.id,
          { eta_status: row.priorStatus as string },
          { onlySubmitting: true, notInStatuses: ['valid', 'submitted', 'approved'] },
        );
      }
    };

    let submissionData: any = null;
    try {
      // Serialize each claimed sale to ETA format
      const documents: any[] = [];
      for (const row of claimed) {
        try {
          const doc = await this.etaSerializer.serializeSaleToEtaFormat(tenantId, row.id);
          documents.push(doc);
        } catch (err: any) {
          this.logger.error(`Failed to serialize invoice ${row.id}: ${err.message}`);
          throw new BadRequestException(`خطأ في معالجة بيانات الفاتورة رقم ${row.id}: ${err.message}`);
        }
      }

      // Real API submission
      try {
        const response = await safeFetch(`${baseUrl}/api/v1/documentsubmissions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ documents }),
        });

        if (!response.ok) {
          let errBody: any = null;
          try {
            errBody = await response.json();
          } catch {
            errBody = { message: response.statusText };
          }
          const errorDetail = errBody.error_description || errBody.message || JSON.stringify(errBody);
          this.logger.error(`ETA submission error: ${errorDetail}`);
          throw new BadRequestException(`فشل تقديم الفواتير إلى مصلحة الضرائب: ${errorDetail}`);
        }

        submissionData = await response.json();
      } catch (error: any) {
        if (error instanceof BadRequestException) throw error;
        this.logger.error(`ETA network or submission error: ${error.message}`);
        throw new BadRequestException(`خطأ أثناء الاتصال بمصلحة الضرائب المصرية: ${error.message}`);
      }
    } catch (error) {
      // Serialize, network and HTTP failures all release the claim:
      // every invoice returns to its exact prior status (CAS on
      // 'submitting', so a status another actor moved is untouched).
      await restoreClaimed(claimed).catch(() => undefined);
      throw error;
    }

    // INV-ETA-EMPTY-RESPONSE-NEVER-SUBMITS: the submission id comes
    // from ETA or not at all — never invented. A response with no
    // submission id and no document arrays proves nothing about any
    // invoice, so no status below may treat it as acceptance.
    const submissionId: string | null = submissionData?.submissionId ?? null;
    const acceptedDocuments: Array<{ uuid?: string; internalId?: string }> = submissionData?.acceptedDocuments || [];
    const rejectedDocuments: Array<{ internalId?: string; error?: any }> = submissionData?.rejectedDocuments || [];

    // Final transitions bind to the claimed invoice id and only
    // while this attempt still owns its 'submitting' claim.
    const mentioned = new Set<number>();
    const matchClaimed = (internalId?: string): ClaimedInvoice | undefined =>
      internalId
        ? claimed.find((row) => String(row.id) === internalId || (row.docNo != null && row.docNo === internalId))
        : undefined;

    for (const acc of acceptedDocuments) {
      const row = matchClaimed(acc.internalId);
      if (!row) continue;
      mentioned.add(row.id);
      await this.updateEtaSale(
        tenantId,
        row.id,
        {
          eta_status: 'submitted',
          // Never overwrite the original eta_uuid.
          eta_uuid: acc.uuid || null,
          eta_submission_id: submissionId,
        },
        { onlySubmitting: true, etaUuidNull: true, notInStatuses: ['valid', 'submitted', 'approved'] },
      );
    }

    for (const rej of rejectedDocuments) {
      const row = matchClaimed(rej.internalId);
      if (!row) continue;
      mentioned.add(row.id);
      await this.updateEtaSale(
        tenantId,
        row.id,
        { eta_status: 'failed', eta_submission_id: submissionId },
        // A duplicate attempt never flips an approved/submitted
        // invoice to failed.
        { onlySubmitting: true, notInStatuses: ['valid', 'submitted', 'approved'] },
      );
    }

    // Unmentioned invoices — including the wholly empty response —
    // restore their prior status and stay in the pending queue.
    await restoreClaimed(claimed.filter((row) => !mentioned.has(row.id)));
    const unverifiedCount = Math.max(0, claimed.length - mentioned.size);

    return {
      success: true,
      submissionId,
      acceptedCount: acceptedDocuments.length,
      rejectedCount: rejectedDocuments.length,
      unverifiedCount,
      rejectedDocuments,
      message:
        acceptedDocuments.length === 0 && rejectedDocuments.length === 0
          ? 'لم تؤكد مصلحة الضرائب استلام أي وثيقة؛ بقيت الفواتير معلقة للتحقق أو إعادة الإرسال'
          : rejectedDocuments.length > 0
            ? `تم إرسال ${acceptedDocuments.length} وثيقة ورفض ${rejectedDocuments.length}`
            : 'تم إرسال الفواتير إلى منظومة الضرائب المصرية بنجاح',
    };
  }

  async checkSubmissionStatus(tenantId: string, submissionId: string) {
    const settings = await this.taxSettings.getSettings(tenantId, 'ETA_EGYPT');
    if (!settings) throw new BadRequestException('إعدادات الضرائب غير موجودة');

    const token = await this.etaAuthService.getAccessToken(tenantId);
    const baseUrl =
      settings.environment === 'production'
        ? 'https://api.invoicing.eta.gov.eg'
        : 'https://api.preprod.invoicing.eta.gov.eg';

    try {
      const response = await safeFetch(`${baseUrl}/api/v1/documentsubmissions/${submissionId}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      });

      if (!response.ok) {
        throw new BadRequestException(`فشل الاستعلام عن حزمة الإرسال: ${response.statusText}`);
      }

      const statusData = await response.json();

      // If document status is returned, update corresponding sales in DB
      const documentSummary = statusData.documentSummary || [];
      for (const doc of documentSummary) {
        if (doc.uuid && doc.status) {
          const mappedStatus =
            doc.status.toLowerCase() === 'valid'
              ? 'valid'
              : doc.status.toLowerCase() === 'invalid'
                ? 'failed'
                : 'submitted';
          await this.updateEtaSale(
            tenantId,
            null,
            { eta_status: mappedStatus },
            { etaUuid: doc.uuid, notInStatuses: ['valid', 'approved'] },
          );
        }
      }

      return {
        success: true,
        data: statusData,
      };
    } catch (error: any) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException(error.message || 'فشل الاستعلام من منظومة الضرائب');
    }
  }

  async getDocumentDetails(tenantId: string, uuid: string) {
    const settings = await this.taxSettings.getSettings(tenantId, 'ETA_EGYPT');
    if (!settings) throw new BadRequestException('إعدادات الضرائب غير موجودة');

    const token = await this.etaAuthService.getAccessToken(tenantId);
    const baseUrl =
      settings.environment === 'production'
        ? 'https://api.invoicing.eta.gov.eg'
        : 'https://api.preprod.invoicing.eta.gov.eg';

    try {
      const response = await safeFetch(`${baseUrl}/api/v1/documents/${uuid}/raw`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      });

      if (!response.ok) {
        throw new BadRequestException(`فشل جلب تفاصيل الوثيقة: ${response.statusText}`);
      }

      const rawDoc = await response.json();
      return {
        success: true,
        data: rawDoc,
      };
    } catch (error: any) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException(error.message || 'فشل جلب بيانات الوثيقة');
    }
  }
}

import { Inject, Injectable, BadRequestException, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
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
      claimToken?: string;
      fromStatuses?: string[];
      staleClaimOnly?: boolean;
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
    // INV-CLOSURE-BATCH2-A2-ETA-CLAIM-TOKEN: only the attempt that
    // owns the claim token may move the invoice out of 'submitting'.
    if (opts.claimToken) query = query.where('eta_claim_owner_token', '=', opts.claimToken);
    if (opts.fromStatuses?.length) query = query.where('eta_status', 'in', opts.fromStatuses);
    if (opts.staleClaimOnly) {
      query = query.where((eb) =>
        eb.or([eb('eta_claimed_at', 'is', null), eb('eta_claimed_at', '<', sql<Date>`NOW() - INTERVAL '15 minutes'`)]),
      );
    }
    // Atomic conditional UPDATE ... RETURNING: the returned rows
    // are the proof this attempt won the transition.
    const rows = await query.returning('id').execute();
    return rows.length;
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

    // INV-CLOSURE-BATCH2-A2-ETA-CLAIM-TOKEN: one claim owner token
    // (UUID) per submission attempt. The claim itself is a single
    // atomic UPDATE ... WHERE eta_status IN ('pending','failed')
    // (or NULL) AND eta_uuid IS NULL ... RETURNING, stamped with
    // the token; submitted/accepted/valid/in_progress/approved and
    // manual_review invoices can never be claimed, so they are
    // never resent. Only the token owner may restore or finalize.
    // A stale 'submitting' claim is NEVER auto-reclaimed (its
    // sender may have reached ETA): it moves to 'manual_review',
    // which blocks every resend until ETA status verification
    // (checkSubmissionStatus) or an explicit manual release.
    const claimToken = randomUUID();
    const claimedIds = Array.from(new Set(invoiceIds.map((id) => Number(id)))).sort((a, b) => a - b);
    interface ClaimedInvoice {
      id: number;
      docNo: string | null;
      priorStatus: string | null;
    }
    const FINAL_ETA_STATUSES = ['valid', 'submitted', 'approved', 'accepted', 'in_progress'];
    let claimed: ClaimedInvoice[];
    try {
      claimed = await this.db.transaction().execute(async (trx) => {
        const priorById = new Map<number, ClaimedInvoice>();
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
              sql<string | null>`to_jsonb(sales)->>'eta_claimed_at'`.as('eta_claimed_at_text'),
            ])
            .where('tenant_id', '=', tenantId)
            .where('id', '=', id)
            .forUpdate()
            .executeTakeFirst();
          if (!sale) throw new BadRequestException(`الفاتورة رقم ${id} غير موجودة`);
          if (String(sale.doc_status || '') === 'cancelled' || sale.cancelled_at_text != null) {
            throw new BadRequestException(`الفاتورة رقم ${id} ملغية ولا يمكن إرسالها إلى مصلحة الضرائب`);
          }
          const etaStatus = String(sale.eta_status || '');
          if (FINAL_ETA_STATUSES.includes(etaStatus) || sale.eta_uuid) {
            throw new BadRequestException(`الفاتورة رقم ${id} مرسلة/معتمدة بالفعل لدى مصلحة الضرائب ولا تُرسل مرة أخرى`);
          }
          if (etaStatus === 'manual_review') {
            throw new BadRequestException(
              `الفاتورة رقم ${id} في مراجعة يدوية لدى مصلحة الضرائب؛ تحقق من حالتها أو حرّرها يدوياً قبل أي إعادة إرسال`,
            );
          }
          if (etaStatus === 'submitting') {
            const claimedAt = sale.eta_claimed_at_text ? Date.parse(sale.eta_claimed_at_text) : NaN;
            const stale = !Number.isFinite(claimedAt) || claimedAt < Date.now() - 15 * 60 * 1000;
            if (!stale) {
              throw new BadRequestException(
                `الفاتورة رقم ${id} قيد الإرسال بالفعل إلى مصلحة الضرائب؛ انتظر اكتمال المحاولة الحالية`,
              );
            }
            // Stale claim: park it in manual_review and refuse the
            // resend. The parking update must COMMIT even though
            // this attempt is rejected, so it runs in the catch
            // below, outside this (rolling-back) transaction.
            const staleError = new BadRequestException(
              `الفاتورة رقم ${id} كانت قيد إرسال لم يكتمل؛ نُقلت إلى مراجعة يدوية ولا تُعاد إرسالها قبل التحقق من مصلحة الضرائب`,
            ) as BadRequestException & { staleEtaInvoiceId?: number };
            staleError.staleEtaInvoiceId = id;
            throw staleError;
          }
          priorById.set(id, { id, docNo: sale.doc_no ?? null, priorStatus: sale.eta_status ?? null });
        }
        const claimedRows: ClaimedInvoice[] = [];
        for (const id of claimedIds) {
          const prior = priorById.get(id) as ClaimedInvoice;
          const updated = await this.updateEtaSale(
            tenantId,
            id,
            { eta_status: 'submitting', eta_claim_owner_token: claimToken, eta_claimed_at: sql`NOW()` },
            {
              executor: trx,
              etaUuidNull: true,
              ...(prior.priorStatus == null ? { fromStatus: null } : { fromStatuses: ['pending', 'failed'] }),
            },
          );
          if (updated !== 1) {
            // A concurrent attempt claimed (or finalized) this
            // invoice between the check and the atomic claim:
            // roll the whole claim back, send nothing.
            throw new BadRequestException(
              'إحدى الفواتير قيد الإرسال بالفعل إلى مصلحة الضرائب؛ انتظر اكتمال المحاولة الحالية',
            );
          }
          claimedRows.push(prior);
        }
        return claimedRows;
      });
    } catch (error) {
      const staleId = (error as { staleEtaInvoiceId?: number })?.staleEtaInvoiceId;
      if (staleId != null) {
        // Commit the manual_review parking atomically: only while
        // the row is still the same stale claim.
        await this.updateEtaSale(
          tenantId,
          staleId,
          { eta_status: 'manual_review' },
          { fromStatus: 'submitting', staleClaimOnly: true },
        );
        this.logger.warn(
          `ETA stale claim for invoice ${staleId} (tenant ${tenantId}) moved to manual_review; resend refused`,
        );
      }
      throw error;
    }
    const restoreClaimed = async (rows: ClaimedInvoice[]): Promise<void> => {
      for (const row of rows) {
        await this.updateEtaSale(
          tenantId,
          row.id,
          { eta_status: row.priorStatus as string, eta_claim_owner_token: null, eta_claimed_at: null },
          {
            onlySubmitting: true,
            claimToken,
            notInStatuses: ['valid', 'submitted', 'approved', 'accepted', 'in_progress'],
          },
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
          eta_claim_owner_token: null,
          eta_claimed_at: null,
        },
        {
          onlySubmitting: true,
          claimToken,
          etaUuidNull: true,
          notInStatuses: ['valid', 'submitted', 'approved', 'accepted', 'in_progress'],
        },
      );
    }

    for (const rej of rejectedDocuments) {
      const row = matchClaimed(rej.internalId);
      if (!row) continue;
      mentioned.add(row.id);
      await this.updateEtaSale(
        tenantId,
        row.id,
        {
          eta_status: 'failed',
          eta_submission_id: submissionId,
          eta_claim_owner_token: null,
          eta_claimed_at: null,
        },
        // A duplicate attempt never flips an approved/submitted
        // invoice to failed, and only the claim owner finalizes.
        {
          onlySubmitting: true,
          claimToken,
          notInStatuses: ['valid', 'submitted', 'approved', 'accepted', 'in_progress'],
        },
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
          const docStatus = String(doc.status).toLowerCase();
          const mappedStatus =
            docStatus === 'valid'
              ? 'valid'
              : docStatus === 'invalid' || docStatus === 'rejected'
                ? 'failed'
                : docStatus === 'accepted'
                  ? 'accepted'
                  : docStatus === 'in_progress' || docStatus === 'inprogress'
                    ? 'in_progress'
                    : 'submitted';
          // ETA status verification is one of the two stale-claim
          // recovery paths: it may move a manual_review invoice to
          // the verified state (failed = resubmittable), but never
          // flips a final valid/approved/accepted invoice.
          await this.updateEtaSale(
            tenantId,
            null,
            {
              eta_status: mappedStatus,
              eta_claim_owner_token: null,
              eta_claimed_at: null,
              // A verified-invalid document is dead at ETA: clear
              // its uuid so the corrected invoice can be claimed
              // and resent as a new document.
              ...(mappedStatus === 'failed' ? { eta_uuid: null } : {}),
            },
            { etaUuid: doc.uuid, notInStatuses: ['valid', 'approved', 'accepted'] },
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

  /**
   * INV-CLOSURE-BATCH2-A2-ETA-CLAIM-TOKEN: the explicit human exit
   * from manual_review. Only a manual_review invoice with no ETA
   * uuid can be released back to pending; anything ETA already
   * knows about stays final and is never resent.
   */
  async releaseManualReviewClaim(tenantId: string, invoiceId: number) {
    const updated = await this.updateEtaSale(
      tenantId,
      invoiceId,
      { eta_status: 'pending', eta_claim_owner_token: null, eta_claimed_at: null },
      { fromStatus: 'manual_review', etaUuidNull: true },
    );
    if (updated !== 1) {
      throw new BadRequestException(
        `الفاتورة رقم ${invoiceId} ليست في مراجعة يدوية قابلة للتحرير (أو لدى مصلحة الضرائب بالفعل)`,
      );
    }
    this.logger.warn(`ETA manual_review claim released for invoice ${invoiceId} (tenant ${tenantId})`);
    return { success: true, invoiceId, etaStatus: 'pending' };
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

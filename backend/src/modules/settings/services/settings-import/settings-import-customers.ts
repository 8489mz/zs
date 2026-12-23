import { sql, type Kysely, type Transaction } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import {
  MAX_IMPORT_ROWS_PER_REQUEST,
  cleanString,
  normalizePhoneText,
  toNumber,
  normalizeNumberText,
  type DbExecutor,
  type TenantScope,
} from './settings-import-shared';
import type { Database } from '../../../../database/database.types';
import { parseCustomerRepAssignment, type ImportRepRef } from './customer-rep-assignment';
import type { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import type { AuditService } from '../../../../core/audit/audit.service';

export class SettingsImportCustomers {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly bound: {
      scope: (actor: AuthContext) => TenantScope;
      tenantFields: (actor: AuthContext) => Record<string, string>;
      addCustomerOpeningBalance: (
        db: Transaction<Database>,
        customerId: number,
        amount: number,
        actor: AuthContext,
      ) => Promise<void>;
      // Optional only so older spec harnesses keep compiling;
      // production wires it, and an explicit wallet change without
      // it fails closed (no wallet move without its GL leg).
      addCustomerOpeningStoreCredit?: (
        db: Transaction<Database>,
        customerId: number,
        amount: number,
        actor: AuthContext,
      ) => Promise<void>;
    },
  ) {}

  private scope(actor: AuthContext): TenantScope {
    return this.bound.scope(actor);
  }
  private tenantFields(actor: AuthContext): Record<string, string> {
    return this.bound.tenantFields(actor);
  }
  private async addCustomerOpeningBalance(
    db: Transaction<Database>,
    customerId: number,
    amount: number,
    actor: AuthContext,
  ): Promise<void> {
    return this.bound.addCustomerOpeningBalance(db, customerId, amount, actor);
  }
  private async addCustomerOpeningStoreCredit(
    db: Transaction<Database>,
    customerId: number,
    amount: number,
    actor: AuthContext,
  ): Promise<void> {
    if (Math.abs(Number(amount || 0)) <= 0.0001) return;
    if (!this.bound.addCustomerOpeningStoreCredit) {
      throw new AppError(
        'Accounting services are required for imported store credit',
        'STORE_CREDIT_LEDGER_UNAVAILABLE',
        500,
      );
    }
    return this.bound.addCustomerOpeningStoreCredit(db, customerId, amount, actor);
  }

  async importCustomers(rows: unknown[], actor: AuthContext): Promise<Record<string, unknown>> {
    if (!Array.isArray(rows)) throw new AppError('rows must be an array', 'IMPORT_ROWS_INVALID', 400);
    if (rows.length > MAX_IMPORT_ROWS_PER_REQUEST)
      throw new AppError('rows exceed the 1000-row per-request limit', 'IMPORT_ROWS_TOO_MANY', 400);
    const scope = this.scope(actor);
    const result = await this.db.transaction().execute(async (trx) => {
      let inserted = 0;
      let updated = 0;
      let skipped = 0;
      const warnings: string[] = [];
      const unlinkedReps: Array<{ row: number; customerName: string; repName: string }> = [];

      // Registered active reps of this tenant, loaded once: the reps
      // column may name several reps per row, and a name that matches
      // none of them must warn instead of silently staying unlinked.
      // Existence check first: a failed query inside the import
      // transaction would abort it (25P02) even when caught, so a
      // minimal schema without the reps table must never be queried.
      let registeredReps: ImportRepRef[] = [];
      const repsTable = await sql<{ reg: string | null }>`
        SELECT to_regclass('public.delivery_representatives')::text AS reg
      `.execute(trx);
      if (repsTable.rows[0]?.reg) {
        const repRows = await trx
          .selectFrom('delivery_representatives')
          .select(['id', 'name'])
          .where('tenant_id', '=', scope.tenantId)
          .where('is_active', '=', true)
          .execute();
        registeredReps = repRows.map((rep) => ({ id: Number(rep.id), name: String(rep.name || '') }));
      }

      for (const [rowIndex, rawRow] of rows.entries()) {
        const row = rawRow as Record<string, unknown>;
        const name = cleanString(
          row.name ||
            row['اسم العميل'] ||
            row['اسم العميل (إجباري)'] ||
            row['اسم المحل'] ||
            row['اسم العميل / المحل (إجباري)'],
        );
        if (!name) {
          skipped += 1;
          continue;
        }
        const phone = normalizePhoneText(row.phone || row['رقم الموبايل'] || row['الموبايل'] || row['الهاتف']);
        const existing = phone
          ? await trx
              .selectFrom('customers')
              .select(['id', 'balance', 'store_credit_balance', 'metadata'])
              .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
              .where('phone', '=', phone)
              .where('is_active', '=', true)
              .executeTakeFirst()
          : await trx
              .selectFrom('customers')
              .select(['id', 'balance', 'store_credit_balance', 'metadata'])
              .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
              .where(sql`LOWER(name)`, '=', name.toLowerCase())
              .where('is_active', '=', true)
              .executeTakeFirst();
        const openingBalance = toNumber(
          normalizeNumberText(row.openingBalance || row.balance || row['رصيد افتتاحي'] || 0),
        );
        // Wallet wipe guard: the wallet column is OPTIONAL in an
        // import file. Absent/empty means "not managed by this
        // import" and must preserve the stored wallet — the old
        // code defaulted it to 0 and overwrote every existing
        // customer's store credit on any re-import that lacked the
        // column. Only an explicitly supplied value (including an
        // explicit 0) is a target, applied as a signed delta
        // through the wallet owner + GL, never an absolute set.
        const rawStoreCredit = row.storeCreditBalance ?? row['رصيد محفظة'];
        const hasStoreCredit =
          rawStoreCredit !== undefined && rawStoreCredit !== null && String(rawStoreCredit).trim() !== '';
        const storeCreditBalance = hasStoreCredit ? toNumber(normalizeNumberText(rawStoreCredit)) : 0;

        // Customer Type resolution
        const rawType = cleanString(row.type || row['نوع العميل'] || row['نوع العميل (نقدي / آجل)']).toLowerCase();
        let customerType: 'cash' | 'vip' | 'credit' | 'wholesale' = 'cash';
        if (rawType.includes('vip') || rawType.includes('مميز')) {
          customerType = 'vip';
        } else if (rawType.includes('credit') || rawType.includes('آجل') || rawType.includes('اجل')) {
          customerType = 'credit';
        } else if (rawType.includes('wholesale') || rawType.includes('جملة') || rawType.includes('جمله')) {
          customerType = 'wholesale';
        }

        const payload = {
          name,
          phone,
          address: cleanString(row.address || row['العنوان'] || row['العنوان التفصيلي']),
          customer_type: customerType,
          credit_limit: toNumber(normalizeNumberText(row.creditLimit || row['الحد الائتماني'] || 0)),
          company_name: cleanString(row.companyName || row['اسم الشركة'] || row['اسم المنشأة / الشركة']),
          tax_number: cleanString(row.taxNumber || row['الرقم الضريبي']),
        };

        // Van & wholesale operational fields
        const customerCode = cleanString(
          row.customerCode ||
            row.customer_code ||
            row.code ||
            row['كود المحل / العميل'] ||
            row['كود العميل'] ||
            row['كود المحل'],
        );
        const route = cleanString(
          row.route || row['خط السير / مسار التوزيع'] || row['خط السير / المنطقة'] || row['خط السير'],
        );
        const district = cleanString(
          row.district || row.area || row['الحي / المربع السكني'] || row['الحي'] || row['المنطقة'],
        );
        const visitDay = cleanString(
          row.visitDay || row.visit_day || row['يوم الزيارة الأسبوعي'] || row['يوم الزيارة'],
        );
        const rawVisitDays = cleanString(
          row.visitDays || row.visit_days || row['أيام الزيارة (إن تعددت)'] || row['أيام الزيارة'],
        );
        const routeSequence = toNumber(
          normalizeNumberText(row.routeSequence || row.route_sequence || row['ترتيب خط السير'] || 0),
        );
        const assignedRepName = cleanString(
          row.assignedRepName ||
            row.assigned_rep_name ||
            row.assignedRep ||
            row['المندوبون المسؤولون'] ||
            row['المناديب المسؤولون'] ||
            row['المندوب المسؤول / المخصص'] ||
            row['المندوب المسؤول'] ||
            row['المندوب'],
        );
        const locationUrl = cleanString(
          row.locationUrl || row.location_url || row.gps || row.maps || row['رابط الموقع / GPS'] || row['رابط الموقع'],
        );
        const priceTier = cleanString(row.priceTier || row.price_tier || row['فئة السعر']);
        const category = cleanString(
          row.category || row.businessType || row['نوع النشاط / التصنيف'] || row['نوع النشاط'],
        );
        const notes = cleanString(row.notes || row['ملاحظات']);
        const ownerName = cleanString(
          row.ownerName || row.owner_name || row['اسم صاحب المحل'] || row['صاحب المحل'] || row['اسم المالك'],
        );
        const phone2 = normalizePhoneText(
          row.phone2 ||
            row.secondPhone ||
            row.mobile2 ||
            row['رقم موبايل تاني'] ||
            row['موبايل تاني'] ||
            row['رقم الموبايل الثاني'] ||
            row['الموبايل الثاني'] ||
            row['هاتف آخر'],
        );

        // Reps + visit days: multi-rep names, plain unified days, or
        // the per-rep "name: days | name: days" form — one parser,
        // stored in the customer-screen model (assigned_rep_ids +
        // rep_schedules). Unmatched names warn with the sheet row;
        // the customer still imports, and re-importing after the rep
        // is registered links him on the same customer record.
        const assignment = parseCustomerRepAssignment({
          repsCell: assignedRepName,
          visitDaysCell: rawVisitDays,
          legacyVisitDayCell: visitDay,
          reps: registeredReps,
        });
        const visitDays = assignment.visitDays;
        for (const repName of assignment.unlinkedNames) {
          unlinkedReps.push({ row: rowIndex + 2, customerName: name, repName });
          warnings.push(
            `الصف ${rowIndex + 2} (${name}): المندوب "${repName}" غير مسجل أو الاسم مكتوب غلط — تم استيراد العميل بدون ربطه بهذا المندوب. سجّل المندوب بنفس الاسم ثم أعد رفع الشيت للربط.`,
          );
        }

        // Parse existing metadata if any
        let existingMeta: Record<string, unknown> = {};
        if (existing?.metadata) {
          if (typeof existing.metadata === 'string') {
            try {
              existingMeta = JSON.parse(existing.metadata);
            } catch {
              existingMeta = {};
            }
          } else if (typeof existing.metadata === 'object') {
            existingMeta = { ...existing.metadata };
          }
        }

        const metaPayload: Record<string, unknown> = { ...existingMeta };
        if (customerCode) {
          metaPayload.customer_code = customerCode;
          metaPayload.code = customerCode;
        }
        if (route) metaPayload.route = route;
        if (district) {
          metaPayload.district = district;
          metaPayload.area = district;
        }
        if (assignment.hasVisitDays) {
          metaPayload.visit_days = visitDays;
          metaPayload.visit_day = visitDays[0] || '';
          // Per-rep form stores schedules; the plain form is the
          // unified schedule the customer screen writes as [].
          metaPayload.rep_schedules = assignment.perRepDays ? assignment.repSchedules : [];
        }
        if (routeSequence > 0) metaPayload.route_sequence = routeSequence;
        if (assignment.hasAssignment) {
          metaPayload.assigned_rep_ids = assignment.linkedReps.map((rep) => rep.id);
          metaPayload.assigned_rep_id = assignment.linkedReps[0]?.id ?? null;
          metaPayload.assigned_rep_names = assignment.requestedNames;
          metaPayload.assigned_rep_name = assignment.requestedNames.join(' ، ');
          if (assignment.perRepDays) metaPayload.rep_schedules = assignment.repSchedules;
        }
        if (ownerName) metaPayload.owner_name = ownerName;
        if (phone2) metaPayload.phone2 = phone2;
        if (locationUrl) metaPayload.location_url = locationUrl;
        if (priceTier) metaPayload.price_tier = priceTier;
        if (category) metaPayload.category = category;
        if (notes) metaPayload.notes = notes;

        if (existing) {
          if (!metaPayload.customer_code && !metaPayload.code) {
            const defaultCode = `C-${String(existing.id).padStart(4, '0')}`;
            metaPayload.customer_code = defaultCode;
            metaPayload.code = defaultCode;
          }
          await trx
            .updateTable('customers')
            .set({
              name: payload.name,
              phone: payload.phone,
              address: payload.address,
              customer_type: payload.customer_type,
              credit_limit: payload.credit_limit,
              company_name: payload.company_name,
              tax_number: payload.tax_number,
              metadata: JSON.stringify(metaPayload),
              updated_at: sql`NOW()`,
            })
            .where('id', '=', Number(existing.id))
            .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
            .execute();
          if (hasStoreCredit) {
            await this.addCustomerOpeningStoreCredit(
              trx,
              Number(existing.id),
              storeCreditBalance - Number(existing.store_credit_balance || 0),
              actor,
            );
          }
          updated += 1;
        } else {
          const insertedRow = await trx
            .insertInto('customers')
            .values({
              name: payload.name,
              phone: payload.phone,
              address: payload.address,
              customer_type: payload.customer_type,
              credit_limit: payload.credit_limit,
              company_name: payload.company_name,
              tax_number: payload.tax_number,
              balance: 0,
              // Opening wallet lands through
              // addCustomerOpeningStoreCredit below (wallet + GL
              // together), never seeded silently on the insert.
              store_credit_balance: 0,
              metadata: JSON.stringify(metaPayload),
              is_active: true,
              tenant_id: this.tenantFields(actor).tenant_id,
              account_id: this.tenantFields(actor).account_id,
            })
            .returning('id')
            .executeTakeFirstOrThrow();

          const newId = Number(insertedRow.id);
          const finalCode = customerCode || `C-${String(newId).padStart(4, '0')}`;
          if (!metaPayload.customer_code || metaPayload.customer_code !== finalCode) {
            metaPayload.customer_code = finalCode;
            metaPayload.code = finalCode;
            await trx
              .updateTable('customers')
              .set({ metadata: JSON.stringify(metaPayload) })
              .where('id', '=', newId)
              .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
              .execute();
          }

          await this.addCustomerOpeningBalance(trx, newId, openingBalance, actor);
          if (hasStoreCredit) {
            await this.addCustomerOpeningStoreCredit(trx, newId, storeCreditBalance, actor);
          }
          inserted += 1;
        }
      }

      return { inserted, updated, skipped, warnings, unlinkedReps };
    });

    await this.audit.log(
      'استيراد عملاء',
      `تم استيراد/تحديث ${result.inserted + result.updated} عميل على يد ${actor.username}`,
      actor,
    );
    return {
      ok: true,
      inserted: result.inserted,
      updated: result.updated,
      skipped: result.skipped,
      warnings: result.warnings,
      unlinkedReps: result.unlinkedReps,
    };
  }
}

import { sql, type Kysely, type Transaction } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import {
  MAX_IMPORT_ROWS_PER_REQUEST,
  cleanString,
  normalizePhoneText,
  normalizeArabicNameKey,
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

      // INV-IMPORT-CUSTOMER-MATCHING: match code -> phone+name ->
      // Arabic-normalized name, loaded once. Phone alone merged two
      // shops of one owner; exact-name alone duplicated أبو/ابو
      // spellings and re-posted the opening debt on the copy.
      type ExistingCustomer = {
        id: number;
        name: string;
        phone: string | null;
        address: string | null;
        customer_type: string | null;
        credit_limit: unknown;
        company_name: string | null;
        tax_number: string | null;
        balance: unknown;
        store_credit_balance: unknown;
        metadata: unknown;
      };
      const existingCustomers = (await trx
        .selectFrom('customers')
        .select([
          'id',
          'name',
          'phone',
          'address',
          'customer_type',
          'credit_limit',
          'company_name',
          'tax_number',
          'balance',
          'store_credit_balance',
          'metadata',
        ])
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .where('is_active', '=', true)
        .orderBy('id', 'asc')
        .execute()) as unknown as ExistingCustomer[];
      const metaOf = (c: ExistingCustomer): Record<string, unknown> => {
        if (!c.metadata) return {};
        if (typeof c.metadata === 'string') {
          try {
            return JSON.parse(c.metadata);
          } catch {
            return {};
          }
        }
        return typeof c.metadata === 'object' ? { ...(c.metadata as Record<string, unknown>) } : {};
      };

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
        const earlyCode = cleanString(
          row.customerCode ||
            row.customer_code ||
            row.code ||
            row['كود المحل / العميل'] ||
            row['كود العميل'] ||
            row['كود المحل'],
        );
        const nameKey = normalizeArabicNameKey(name);
        const byCode = earlyCode
          ? existingCustomers.find((c) => String(metaOf(c).customer_code || metaOf(c).code || '') === earlyCode)
          : undefined;
        const byPhoneAndName = phone
          ? existingCustomers.find(
              (c) => normalizePhoneText(c.phone) === phone && normalizeArabicNameKey(c.name) === nameKey,
            )
          : undefined;
        const byName = existingCustomers.find((c) => normalizeArabicNameKey(c.name) === nameKey);
        const phoneOwner = phone ? existingCustomers.find((c) => normalizePhoneText(c.phone) === phone) : undefined;
        const existing = byCode || byPhoneAndName || byName;
        if (!existing && phoneOwner) {
          warnings.push(
            `الصف ${rowIndex + 2} (${name}): رقم الموبايل ${phone} مسجل على عميل آخر "${phoneOwner.name}" — تم إنشاء عميل منفصل ولم يتم الدمج.`,
          );
        }
        if (existing && existing.name !== name && normalizeArabicNameKey(existing.name) === nameKey) {
          warnings.push(
            `الصف ${rowIndex + 2} (${name}): طابق عميلًا موجودًا بإملاء مختلف "${existing.name}" — تم التحديث على نفس العميل ولم يتم إنشاء نسخة.`,
          );
        }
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
          credit_limit: toNumber(normalizeNumberText(row.creditLimit ?? row['الحد الائتماني'] ?? 0)),
          company_name: cleanString(row.companyName || row['اسم الشركة'] || row['اسم المنشأة / الشركة']),
          tax_number: cleanString(row.taxNumber || row['الرقم الضريبي']),
        };

        const effectiveCreditLimit =
          (row.creditLimit ?? row['الحد الائتماني']) != null &&
          String(row.creditLimit ?? row['الحد الائتماني']).trim() !== ''
            ? payload.credit_limit
            : existing
              ? Number(existing.credit_limit || 0)
              : payload.credit_limit;
        if (!existing && openingBalance > 0 && effectiveCreditLimit < openingBalance) {
          warnings.push(
            `الصف ${rowIndex + 2} (${name}): الحد الائتماني (${effectiveCreditLimit}) أقل من الدين الافتتاحي (${openingBalance})؛ سيتوقف البيع الآجل حتى يتم رفع الحد الائتماني أو سداد جزء من المديونية.`,
          );
        }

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
        if (route && existingMeta.route && String(existingMeta.route) !== route) {
          warnings.push(
            `الصف ${rowIndex + 2} (${name}): خط السير في الشيت "${route}" مختلف عن المسجل "${String(existingMeta.route)}" — تم اعتماد خط الشيت، وربط المناديب محفوظ للكل.`,
          );
        }
        if (route) {
          // Shared shop route cell "عربية 1961 و 9471": split into
          // both routes so the shop appears under each van route
          // instead of a third route matching neither filter.
          const routeParts = route
            .split(/\s+و\s+/)
            .map((part) => part.trim())
            .filter(Boolean);
          if (routeParts.length > 1 && routeParts.every((part) => /\d/.test(part) || part.includes('عربية'))) {
            const normalized = routeParts.map((part) =>
              part.includes('عربية') || !/^\d+$/.test(part) ? part : `عربية ${part}`,
            );
            metaPayload.route = normalized[0];
            metaPayload.routes = normalized;
            warnings.push(
              `الصف ${rowIndex + 2} (${name}): خط سير مشترك "${route}" — اتسجل في الخطين ${normalized.join(' و ')}.`,
            );
          } else {
            metaPayload.route = route;
            metaPayload.routes = [route];
          }
        }
        if (district) {
          metaPayload.district = district;
          metaPayload.area = district;
        }
        if (assignment.hasVisitDays) {
          // Union, never replace: a shared shop imported from the
          // second rep's sheet keeps the first rep's days.
          const priorDays = Array.isArray(existingMeta.visit_days) ? (existingMeta.visit_days as string[]) : [];
          const mergedDays = [...new Set([...priorDays, ...visitDays])];
          metaPayload.visit_days = mergedDays;
          metaPayload.visit_day = mergedDays[0] || '';
          if (assignment.perRepDays) {
            const prior = Array.isArray(existingMeta.rep_schedules)
              ? (existingMeta.rep_schedules as Array<Record<string, unknown>>)
              : [];
            const byRep = new Map(prior.map((r) => [Number(r.repId), r]));
            for (const r of assignment.repSchedules)
              byRep.set(Number(r.repId), r as unknown as Record<string, unknown>);
            metaPayload.rep_schedules = [...byRep.values()];
          } else if (!Array.isArray(existingMeta.rep_schedules) || existingMeta.rep_schedules.length === 0) {
            metaPayload.rep_schedules = [];
          }
        }
        if (routeSequence > 0) metaPayload.route_sequence = routeSequence;
        if (assignment.hasAssignment) {
          // INV-VAN-IMPORT-REP-LINK-HEAL: requested names are stored
          // even when no rep matched yet, so registering the rep
          // later heals the link by name; ids stay linked-only.
          // INV-IMPORT-SHARED-SHOP-MERGE: union with existing reps —
          // the second rep's sheet must not unlink the first rep.
          // All-unlinked names preserve the stored link entirely.
          const priorIds = Array.isArray(existingMeta.assigned_rep_ids)
            ? (existingMeta.assigned_rep_ids as unknown[]).map(Number)
            : [];
          const mergedIds = [...new Set([...priorIds, ...assignment.linkedReps.map((rep) => rep.id)])];
          const priorNames = Array.isArray(existingMeta.assigned_rep_names)
            ? (existingMeta.assigned_rep_names as string[])
            : [];
          const mergedNames = [...new Set([...priorNames, ...assignment.requestedNames])];
          metaPayload.assigned_rep_ids = mergedIds;
          metaPayload.assigned_rep_id = mergedIds[0] ?? null;
          metaPayload.assigned_rep_names = mergedNames;
          metaPayload.assigned_rep_name = mergedNames.join(' ، ');
        }
        if (ownerName) metaPayload.owner_name = ownerName;
        if (phone2) metaPayload.phone2 = phone2;
        if (locationUrl) metaPayload.location_url = locationUrl;
        if (priceTier) metaPayload.price_tier = priceTier;
        if (category) metaPayload.category = category;
        if (notes) metaPayload.notes = notes;

        if (existing) {
          // INV-IMPORT-OPENING-BALANCE-NEVER-SILENT: opening balance
          // posts once at creation; a re-import carrying one must
          // say it was ignored, with row + amount, never drop it.
          if (Math.abs(openingBalance) > 0.0001) {
            warnings.push(
              `الصف ${rowIndex + 2} (${name}): العميل مسجل مسبقاً، فتم تجاهل الرصيد الافتتاحي (${openingBalance}) دون تعديل رصيده الحالي. في حال اشتراك أكثر من مندوب في نفس العميل، يُدخل الرصيد الافتتاحي مرة واحدة فقط في صف واحد.`,
            );
          }
          if (!metaPayload.customer_code && !metaPayload.code) {
            const defaultCode = `C-${String(existing.id).padStart(4, '0')}`;
            metaPayload.customer_code = defaultCode;
            metaPayload.code = defaultCode;
          }
          await trx
            .updateTable('customers')
            .set({
              // Empty cell = not managed by this import: never wipe
              // stored phone/address/type/credit/company/tax.
              name: payload.name,
              phone: payload.phone || existing.phone || undefined,
              address: payload.address || existing.address || undefined,
              customer_type: (rawType ? payload.customer_type : existing.customer_type) as never,
              credit_limit:
                (row.creditLimit ?? row['الحد الائتماني']) != null &&
                String(row.creditLimit ?? row['الحد الائتماني']).trim() !== ''
                  ? payload.credit_limit
                  : Number(existing.credit_limit || 0),
              company_name: payload.company_name || existing.company_name || undefined,
              tax_number: payload.tax_number || existing.tax_number || undefined,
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
          Object.assign(existing, {
            name: payload.name,
            phone: payload.phone || existing.phone || undefined,
            metadata: JSON.stringify(metaPayload),
          });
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
          existingCustomers.push({
            id: newId,
            name: payload.name,
            phone: payload.phone,
            address: payload.address,
            customer_type: payload.customer_type,
            credit_limit: payload.credit_limit,
            company_name: payload.company_name,
            tax_number: payload.tax_number,
            balance: openingBalance,
            store_credit_balance: 0,
            metadata: JSON.stringify(metaPayload),
          });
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

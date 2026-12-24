import { Kysely, sql, type Transaction } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AuditService } from '../../../core/audit/audit.service';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { AppError } from '../../../common/errors/app-error';
import { UpsertCustomerDto } from '../dto/upsert-customer.dto';
import { readTypedCustomerCode, resolveEffectiveCustomerCode } from '../helpers/customer-code.helper';
import { validateAndNormalizePhone } from '../../../core/utils/phone-utils';
import { extractCustomerVisitDays } from '../../delivery-reps/van-routes-schedule.util';
import {
  extractAssignedRepIdsFromMetadata,
  listRepScopedCustomerIds,
  resolveRestrictedRepId,
} from '../../../common/utils/rep-linked-user.util';
import type { RawBuilder } from 'kysely';
import {
  assertAssignedRepIdsInTenant,
  assertCanAssignCustomerReps,
  assertCanManageCustomerCreditTerms,
  clampCreditDays,
  customerRepAssignmentChanged,
  parseCustomerMetadata,
} from '../../../common/utils/customer-credit-permissions.util';
import { loadRepPermissions } from '../../../common/utils/rep-settings.slice';

export interface CustomerCrudSliceBoundDeps {
  tenantPredicate: (actor: AuthContext, alias?: string) => RawBuilder<boolean>;
  tenantId: (actor: AuthContext) => string;
  tenantFields: (actor: AuthContext) => { tenant_id: string; account_id: string };
  customerNameExists: (name: string, actor: AuthContext, excludeId?: number) => Promise<boolean>;
  findCustomerByPhone: (
    phone: string,
    actor: AuthContext,
    excludeId?: number,
  ) => Promise<{ id: number; name: string; phone: string } | null>;
  buildDuplicatePhoneWarning: (existing: { id: number; name: string; phone: string }) => Record<string, unknown>;
  addCustomerOpeningBalance: (
    customerId: number,
    amount: number,
    actor: AuthContext,
    db: Transaction<Database>,
  ) => Promise<void>;
  // Optional only so older spec harnesses constructing this slice
  // keep compiling; production wires it, and a non-zero opening
  // wallet without it fails closed (no wallet without its GL leg).
  addCustomerOpeningStoreCredit?: (
    customerId: number,
    amount: number,
    actor: AuthContext,
    db: Transaction<Database>,
  ) => Promise<void>;
  listCustomers: (query: Record<string, unknown>, actor: AuthContext) => Promise<Record<string, unknown>>;
}

export class CustomerCrudSlice {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly bound: CustomerCrudSliceBoundDeps,
  ) {}

  private tenantPredicate(actor: AuthContext, alias?: string) {
    return this.bound.tenantPredicate(actor, alias);
  }

  private tenantId(actor: AuthContext): string {
    return this.bound.tenantId(actor);
  }

  private tenantFields(actor: AuthContext) {
    return this.bound.tenantFields(actor);
  }

  private async customerNameExists(name: string, actor: AuthContext, excludeId?: number): Promise<boolean> {
    return this.bound.customerNameExists(name, actor, excludeId);
  }

  private async findCustomerByPhone(
    phone: string,
    actor: AuthContext,
    excludeId?: number,
  ): Promise<{ id: number; name: string; phone: string } | null> {
    return this.bound.findCustomerByPhone(phone, actor, excludeId);
  }

  private buildDuplicatePhoneWarning(existing: { id: number; name: string; phone: string }): Record<string, unknown> {
    return this.bound.buildDuplicatePhoneWarning(existing);
  }

  private async addCustomerOpeningBalance(
    customerId: number,
    amount: number,
    actor: AuthContext,
    db: Transaction<Database>,
  ): Promise<void> {
    return this.bound.addCustomerOpeningBalance(customerId, amount, actor, db);
  }

  private async addCustomerOpeningStoreCredit(
    customerId: number,
    amount: number,
    actor: AuthContext,
    db: Transaction<Database>,
  ): Promise<void> {
    if (Math.abs(Number(amount || 0)) <= 0.0001) return;
    if (!this.bound.addCustomerOpeningStoreCredit) {
      throw new AppError(
        'Accounting services are required for opening store credit',
        'STORE_CREDIT_LEDGER_UNAVAILABLE',
        500,
      );
    }
    return this.bound.addCustomerOpeningStoreCredit(customerId, amount, actor, db);
  }

  private async listCustomers(query: Record<string, unknown>, actor: AuthContext): Promise<Record<string, unknown>> {
    return this.bound.listCustomers(query, actor);
  }

  /**
   * F4 (trial problem 4), warn-not-block (user-approved 2026-11-27):
   * a POS "add customer" once created a fake customer ("عميل وهمي
   * للاختبار", 01000000000) because the phone was never required or
   * checked. The first fix made the phone REQUIRED and threw on a
   * missing, malformed, or placeholder phone — but that gate blocked
   * real work (POS quick-create by name only, and editing an
   * existing customer until a valid phone was entered). The phone
   * NEVER blocks now: the same checks still run (the codebase's
   * established validateAndNormalizePhone, plus the minimal
   * placeholder guard for numbers whose subscriber digits past the
   * 3-digit trunk prefix are all identical), but a failure only
   * returns a phoneWarning alongside the phone to store — empty
   * phone stores '' (customers.phone is NOT NULL), an invalid or
   * placeholder phone stores the raw trimmed value (no data is
   * lost), a valid phone stores the normalized national number.
   * The shared validator is untouched: users.service.ts keeps
   * enforcing INVALID_PHONE. Callers decide what to do with the
   * warning (create stores it; update keeps the existing phone on
   * a warned value instead of overwriting a good number).
   */
  private validateCustomerPhone(raw: unknown): { phone: string; warning?: Record<string, unknown> } {
    const trimmed = String(raw || '').trim();
    if (!trimmed) {
      return {
        phone: '',
        warning: { message: 'لم يتم إدخال رقم هاتف لهذا العميل', code: 'CUSTOMER_PHONE_MISSING' },
      };
    }
    const result = validateAndNormalizePhone(trimmed);
    if (!result.isValid) {
      return {
        phone: trimmed,
        warning: { message: result.error || 'رقم الهاتف غير صحيح', code: 'CUSTOMER_PHONE_INVALID' },
      };
    }
    const digits = result.nationalNumber.replace(/\D/g, '');
    const subscriber = digits.slice(3);
    if (subscriber.length >= 4 && [...subscriber].every((d) => d === subscriber[0])) {
      return {
        phone: trimmed,
        warning: {
          message: 'رقم الهاتف يبدو رقماً وهمياً، أدخل رقم هاتف حقيقياً',
          code: 'CUSTOMER_PHONE_PLACEHOLDER',
        },
      };
    }
    return { phone: result.nationalNumber };
  }

  /**
   * INV-VAN-PRICE-LIST-WIRING: resolves a requested price-list
   * assignment to a storable id. null/undefined (no assignment) pass
   * through as null. An unknown id, a foreign-tenant id, or a
   * non-integer is refused with PRICE_LIST_NOT_FOUND (400) before
   * anything is written. An INACTIVE list id is returned as given:
   * the assignment is preserved for reactivation and the engine
   * resolves it as "no list" while it is inactive.
   */
  private async resolveAssignablePriceListId(
    requested: number | null | undefined,
    actor: AuthContext,
  ): Promise<number | null> {
    if (requested == null) return null;
    const id = Number(requested);
    if (!Number.isInteger(id) || id <= 0) {
      throw new AppError('Price list not found', 'PRICE_LIST_NOT_FOUND', 400);
    }
    const list = await this.db
      .selectFrom('price_lists')
      .select(['id'])
      .where('id', '=', id)
      .where('tenant_id', '=', this.tenantId(actor))
      .executeTakeFirst();
    if (!list) throw new AppError('Price list not found', 'PRICE_LIST_NOT_FOUND', 400);
    return id;
  }

  async createCustomer(payload: UpsertCustomerDto, actor: AuthContext): Promise<Record<string, unknown>> {
    const name = String(payload.name || '').trim();
    if (!name) throw new AppError('Customer name is required', 'CUSTOMER_NAME_REQUIRED', 400);
    if (await this.customerNameExists(name, actor))
      throw new AppError('Customer already exists', 'CUSTOMER_EXISTS', 400);
    // F4 warn-not-block: a missing / malformed / placeholder phone
    // never refuses the create; it only returns a phoneWarning.
    const { phone, warning: phoneWarning } = this.validateCustomerPhone(payload.phone);
    // INV-VAN-PRICE-LIST-WIRING: an unknown or foreign list id is
    // refused before anything is written; an inactive list id is
    // stored (assignment preserved for reactivation).
    const priceListId = await this.resolveAssignablePriceListId(payload.priceListId, actor);
    const restrictedRepId = await resolveRestrictedRepId(this.db, this.tenantId(actor), actor);

    const actorRole = String(actor.role || '').trim();
    const isAdminOrManager = ['admin', 'super_admin', 'manager'].includes(actorRole);
    const actorPerms = Array.isArray(actor.permissions) ? actor.permissions : [];
    const hasWildcard = actorPerms.includes('*');

    const requestedStoreCredit = Number(payload.storeCreditBalance || 0);
    if (Math.abs(requestedStoreCredit) > 0.0001 && !isAdminOrManager && !hasWildcard) {
      throw new AppError(
        'لا يُسمح بإدخال رصيد متجر افتتاحي من شاشة الكاشير؛ متاح للإدارة فقط',
        'CUSTOMER_CREDIT_EDIT_FORBIDDEN',
        403,
      );
    }

    const requestedOpeningBalance = Number(payload.balance || 0);
    if (
      Math.abs(requestedOpeningBalance) > 0.0001 &&
      !isAdminOrManager &&
      !hasWildcard &&
      !actorPerms.includes('accounting')
    ) {
      throw new AppError(
        'تسجيل رصيد افتتاحي للعميل يتطلب صلاحية الإدارة أو المحاسبة',
        'CUSTOMER_OPENING_BALANCE_FORBIDDEN',
        403,
      );
    }

    const requestedCustomerType = ['vip', 'credit', 'wholesale', 'half_wholesale'].includes(payload.type as string)
      ? (payload.type as string)
      : 'cash';
    if (
      (requestedCustomerType === 'wholesale' || requestedCustomerType === 'half_wholesale') &&
      !isAdminOrManager &&
      !hasWildcard &&
      !actorPerms.includes('canSellWholesale')
    ) {
      throw new AppError('إنشاء عميل جملة أو نص جملة يتطلب صلاحية البيع بالجملة', 'WHOLESALE_PERMISSION_REQUIRED', 403);
    }

    // Van Package 4 slice B (P1-08): explicit server permissions for
    // credit terms and rep assignment on the back-office create. A
    // cash customer with no limit stays free for every cashier; a
    // credit type, a positive limit, or credit_days in metadata is a
    // credit-terms grant and needs accounting / deliveryRepsAdmin /
    // admin. A restricted rep additionally needs his can_add_customers
    // flag (identity + flag, same as the driver path), and his payload
    // assignment is never honoured — the server stamps himself below.
    const createMeta = parseCustomerMetadata(payload.metadata);
    if (restrictedRepId !== null) {
      const repFlags = await loadRepPermissions(this.db, this.tenantId(actor), restrictedRepId);
      if (!repFlags.can_add_customers) {
        throw new AppError(
          'صلاحية إنشاء العملاء (can_add_customers) مغلقة لهذا المندوب، فلا يمكنه إنشاء عميل جديد',
          'REP_CANNOT_ADD_CUSTOMERS',
          403,
        );
      }
    }
    if (
      requestedCustomerType === 'credit' ||
      Number(payload.creditLimit || 0) > 0 ||
      payload.creditUnlimited === true ||
      createMeta.credit_days !== undefined ||
      createMeta.credit_terms_days !== undefined
    ) {
      assertCanManageCustomerCreditTerms(actor);
    }
    const requestedRepIds = extractAssignedRepIdsFromMetadata(createMeta);
    if (restrictedRepId === null && requestedRepIds.length > 0) {
      assertCanAssignCustomerReps(actor);
      await assertAssignedRepIdsInTenant(this.db, this.tenantId(actor), requestedRepIds);
    }

    // INV-CUSTOMER-CODE-HONORED-ON-CREATE: a code typed in the form is
    // the customer's code — it used to be dropped by the create mutation
    // and then overwritten here with the generated C-<id>, so the typed
    // code never survived (live trial emad 2026-12-02: "CUST-TEST-99"
    // saved as "#C-3070"). A duplicate typed code is refused, like a
    // duplicate product code; only a missing code generates C-<id>.
    const typedCustomerCode = readTypedCustomerCode(payload.metadata);
    if (typedCustomerCode.length > 50)
      throw new AppError('كود العميل طويل جداً (الحد الأقصى 50 حرفاً)', 'CUSTOMER_CODE_INVALID', 400);
    if (typedCustomerCode) {
      const clash = await this.db
        .selectFrom('customers')
        .select('id')
        .where(this.tenantPredicate(actor))
        .where('is_active', '=', true)
        .where(
          sql<boolean>`(lower(metadata->>'customer_code') = ${typedCustomerCode.toLowerCase()} OR lower(metadata->>'code') = ${typedCustomerCode.toLowerCase()})`,
        )
        .executeTakeFirst();
      if (clash) throw new AppError('هذا الكود مستخدم لعميل آخر', 'CUSTOMER_CODE_EXISTS', 400);
    }

    const inserted = await this.db.transaction().execute(async (trx) => {
      const inserted = await trx
        .insertInto('customers')
        .values({
          name,
          phone,
          address: String(payload.address || '').trim(),
          balance: 0,
          customer_type: requestedCustomerType,
          price_list_id: priceListId,
          credit_limit: Number(payload.creditLimit || 0),
          ...(payload.creditUnlimited !== undefined ? { credit_unlimited: Boolean(payload.creditUnlimited) } : {}),
          // Opening wallet is NOT seeded here: it lands through
          // addCustomerOpeningStoreCredit below so the wallet and
          // its 2150 GL leg commit together.
          store_credit_balance: 0,
          company_name: String(payload.companyName || '').trim(),
          tax_number: String(payload.taxNumber || '').trim(),
          metadata: payload.metadata ? JSON.stringify(payload.metadata) : null,
          is_active: true,
          tenant_id: this.tenantFields(actor).tenant_id,
          account_id: this.tenantFields(actor).account_id,
        } as any)
        .returning('id')
        .executeTakeFirstOrThrow();

      await this.addCustomerOpeningBalance(Number(inserted.id), Number(payload.balance || 0), actor, trx);
      await this.addCustomerOpeningStoreCredit(Number(inserted.id), requestedStoreCredit, actor, trx);

      const customerCode = resolveEffectiveCustomerCode(typedCustomerCode, `C-${String(inserted.id).padStart(4, '0')}`);
      const initialMeta: any = {
        ...(payload.metadata || {}),
        customer_code: customerCode,
        code: customerCode,
      };
      if (restrictedRepId !== null) {
        // Server-stamped self-assignment only: a restricted rep's
        // payload can never assign the new customer to another rep.
        initialMeta.assigned_rep_ids = [restrictedRepId];
        initialMeta.assigned_rep_id = restrictedRepId;
        initialMeta.created_by_rep_id = restrictedRepId;
      } else if (requestedRepIds.length === 0) {
        delete initialMeta.assigned_rep_id;
        delete initialMeta.assigned_rep_ids;
      }
      if (initialMeta.credit_days !== undefined || initialMeta.credit_terms_days !== undefined) {
        initialMeta.credit_days = clampCreditDays(initialMeta.credit_days ?? initialMeta.credit_terms_days);
        delete initialMeta.credit_terms_days;
      }
      if (initialMeta.visit_day !== undefined || initialMeta.visit_days !== undefined) {
        const { visitDays, visitDay } = extractCustomerVisitDays(initialMeta);
        initialMeta.visit_days = visitDays;
        initialMeta.visit_day = visitDay;
      }
      await (trx as any)
        .updateTable('customers')
        .set({ metadata: JSON.stringify(initialMeta) })
        .where('id', '=', inserted.id)
        .where('tenant_id', '=', actor.tenantId)
        .execute();

      return inserted;
    });

    const customerCode = resolveEffectiveCustomerCode(typedCustomerCode, `C-${String(inserted.id).padStart(4, '0')}`);
    await this.audit.log('إضافة عميل', `تم إضافة العميل ${name} [${customerCode}] بواسطة ${actor.username}`, actor);

    const listing = await this.listCustomers({}, actor);
    // No duplicate lookup for an empty phone: two phone-less
    // customers are not duplicates of each other. A format warning
    // (missing / invalid / placeholder) wins over a duplicate
    // warning — it describes the value just stored.
    const duplicate = phone ? await this.findCustomerByPhone(phone, actor, Number(inserted.id)) : null;
    return {
      ok: true,
      id: String(inserted.id),
      customers: listing.customers,
      ...(phoneWarning
        ? { phoneWarning }
        : duplicate
          ? { phoneWarning: this.buildDuplicatePhoneWarning(duplicate) }
          : {}),
    };
  }

  async updateCustomer(id: number, payload: UpsertCustomerDto, actor: AuthContext): Promise<Record<string, unknown>> {
    const restrictedRepId = await resolveRestrictedRepId(this.db, this.tenantId(actor), actor);
    if (restrictedRepId !== null) {
      const allowedIds = await listRepScopedCustomerIds(this.db, this.tenantId(actor), restrictedRepId);
      if (!allowedIds.has(Number(id))) {
        throw new AppError('غير مصرح للمندوب بتعديل بيانات عميل غير مسند إليه', 'REP_CUSTOMER_SCOPE_FORBIDDEN', 403);
      }
    }
    const existing = await this.db
      .selectFrom('customers')
      .select([
        'id',
        'phone',
        'balance',
        'store_credit_balance',
        'metadata',
        'price_list_id',
        'customer_type',
        'credit_limit',
        // Tolerant read: databases without the column yield NULL.
        sql<string | null>`to_jsonb(customers)->>'credit_unlimited'`.as('credit_unlimited'),
      ])
      .where('id', '=', id)
      .where('is_active', '=', true)
      .where(this.tenantPredicate(actor))
      .executeTakeFirst();

    if (!existing) throw new AppError('Customer not found', 'CUSTOMER_NOT_FOUND', 404);

    const name = String(payload.name || '').trim();
    if (!name) throw new AppError('Customer name is required', 'CUSTOMER_NAME_REQUIRED', 400);
    if (await this.customerNameExists(name, actor, id))
      throw new AppError('Customer already exists', 'CUSTOMER_EXISTS', 400);
    // F4 warn-not-block: an empty / missing phone in the payload keeps
    // the existing stored phone; an invalid / placeholder phone warns
    // and keeps it too (a bad value never overwrites a good number).
    // Only a valid new phone is stored.
    const trimmedPhone = String(payload.phone || '').trim();
    let phone: string;
    let phoneWarning: Record<string, unknown> | undefined;
    let phoneChanged = false;
    if (!trimmedPhone) {
      phone = existing.phone || '';
    } else {
      const checked = this.validateCustomerPhone(payload.phone);
      if (checked.warning) {
        phone = existing.phone || '';
        phoneWarning = checked.warning;
      } else {
        phone = checked.phone;
        phoneChanged = phone !== (existing.phone || '');
      }
    }

    const requestedBalance = Number(payload.balance ?? existing.balance ?? 0);
    if (Math.abs(Number(existing.balance || 0) - requestedBalance) > 0.0001) {
      throw new AppError(
        'Balance cannot be edited from customer form; use opening balance/import/reconcile flow',
        'CUSTOMER_BALANCE_EDIT_FORBIDDEN',
        400,
      );
    }

    const requestedStoreCredit = Number(payload.storeCreditBalance ?? existing.store_credit_balance ?? 0);
    if (Math.abs(Number(existing.store_credit_balance || 0) - requestedStoreCredit) > 0.0001) {
      throw new AppError('Store credit cannot be edited from customer form', 'CUSTOMER_CREDIT_EDIT_FORBIDDEN', 400);
    }

    // INV-VAN-PRICE-LIST-WIRING: the list assignment is written only
    // when the payload carries the key (absent = unchanged, so
    // callers that do not manage lists never detach one); null
    // clears it. Unknown/foreign ids are refused.
    const priceListId =
      payload.priceListId !== undefined
        ? await this.resolveAssignablePriceListId(payload.priceListId, actor)
        : undefined;
    const existingRecord = existing as unknown as { price_list_id?: number | null; metadata?: unknown };
    if (
      restrictedRepId !== null &&
      priceListId !== undefined &&
      Number(priceListId || 0) !== Number(existingRecord.price_list_id || 0)
    ) {
      throw new AppError('غير مصرح للمندوب بتعديل قائمة أسعار العميل', 'REP_PRICE_LIST_EDIT_FORBIDDEN', 403);
    }

    let existingMetaObj: Record<string, unknown> = {};
    if (typeof existingRecord.metadata === 'string') {
      try {
        const parsed = JSON.parse(existingRecord.metadata);
        if (parsed && typeof parsed === 'object') existingMetaObj = parsed as Record<string, unknown>;
      } catch {
        existingMetaObj = {};
      }
    } else if (existingRecord.metadata && typeof existingRecord.metadata === 'object') {
      existingMetaObj = { ...(existingRecord.metadata as Record<string, unknown>) };
    }

    // Van Package 4 slice B (P1-08): a metadata-less (or partial)
    // update NEVER wipes stored metadata — the payload merges over
    // the existing object, and no payload at all preserves it whole.
    // Creator and customer-code stamps are server-owned: the stored
    // value wins over anything the payload claims.
    const metaToSave: Record<string, unknown> | null = payload.metadata
      ? { ...existingMetaObj, ...payload.metadata }
      : Object.keys(existingMetaObj).length > 0
        ? { ...existingMetaObj }
        : null;
    if (metaToSave && typeof metaToSave === 'object') {
      if (existingMetaObj.created_by_rep_id !== undefined) {
        metaToSave.created_by_rep_id = existingMetaObj.created_by_rep_id;
      } else {
        delete metaToSave.created_by_rep_id;
      }
      if (existingMetaObj.customer_code !== undefined) metaToSave.customer_code = existingMetaObj.customer_code;
      if (existingMetaObj.code !== undefined) metaToSave.code = existingMetaObj.code;
      if (metaToSave.credit_days !== undefined || metaToSave.credit_terms_days !== undefined) {
        metaToSave.credit_days = clampCreditDays(metaToSave.credit_days ?? metaToSave.credit_terms_days);
        delete metaToSave.credit_terms_days;
      }
      if (restrictedRepId !== null) {
        // A restricted rep preserves the stored assignment exactly —
        // no silent auto-append of himself, no reassignment.
        const preservedRepIds = extractAssignedRepIdsFromMetadata(existingMetaObj);
        if (preservedRepIds.length > 0) {
          metaToSave.assigned_rep_ids = preservedRepIds;
          metaToSave.assigned_rep_id = preservedRepIds[0];
        } else {
          delete metaToSave.assigned_rep_ids;
          delete metaToSave.assigned_rep_id;
        }
      }
      if (metaToSave.visit_day !== undefined || metaToSave.visit_days !== undefined) {
        const { visitDays, visitDay } = extractCustomerVisitDays(metaToSave);
        metaToSave.visit_days = visitDays;
        metaToSave.visit_day = visitDay;
      }
    }

    const actorRole = String(actor.role || '').trim();
    const isAdminOrManager = ['admin', 'super_admin', 'manager'].includes(actorRole);
    const actorPerms = Array.isArray(actor.permissions) ? actor.permissions : [];
    const hasWildcard = actorPerms.includes('*');
    const nextCustomerType: 'vip' | 'credit' | 'wholesale' | 'half_wholesale' | 'cash' =
      payload.type === 'vip' ||
      payload.type === 'credit' ||
      payload.type === 'wholesale' ||
      payload.type === 'half_wholesale'
        ? payload.type
        : 'cash';
    if (
      (nextCustomerType === 'wholesale' || nextCustomerType === 'half_wholesale') &&
      nextCustomerType !== String(existing.customer_type || 'cash') &&
      !isAdminOrManager &&
      !hasWildcard &&
      !actorPerms.includes('canSellWholesale')
    ) {
      throw new AppError(
        'تحويل العميل إلى جملة أو نص جملة يتطلب صلاحية البيع بالجملة',
        'WHOLESALE_PERMISSION_REQUIRED',
        403,
      );
    }

    // Van Package 4 slice B (P1-08): changing credit terms or the rep
    // assignment is an explicit-permission act; re-saving the same
    // values (the normal form round-trip) is not.
    const existingCreditLimit = Number((existing as { credit_limit?: unknown }).credit_limit || 0);
    const existingUnlimited = ['true', 't'].includes(String(existing.credit_unlimited ?? ''));
    const creditDaysChanged =
      clampCreditDays(existingMetaObj.credit_days ?? existingMetaObj.credit_terms_days) !==
      clampCreditDays(metaToSave?.credit_days ?? metaToSave?.credit_terms_days);
    if (
      (payload.creditUnlimited !== undefined &&
        Boolean(payload.creditUnlimited) !== existingUnlimited) ||
      Math.abs(Number(payload.creditLimit || 0) - existingCreditLimit) > 0.0001 ||
      (nextCustomerType === 'credit' && String(existing.customer_type || 'cash') !== 'credit') ||
      creditDaysChanged
    ) {
      assertCanManageCustomerCreditTerms(actor);
    }
    if (restrictedRepId === null && customerRepAssignmentChanged(existingMetaObj, metaToSave)) {
      assertCanAssignCustomerReps(actor);
      await assertAssignedRepIdsInTenant(this.db, this.tenantId(actor), extractAssignedRepIdsFromMetadata(metaToSave));
    }

    await this.db
      .updateTable('customers')
      .set({
        name,
        phone,
        address: String(payload.address || '').trim(),
        customer_type: nextCustomerType,
        ...(priceListId !== undefined ? { price_list_id: priceListId } : {}),
        credit_limit: Number(payload.creditLimit || 0),
        ...(payload.creditUnlimited !== undefined ? { credit_unlimited: Boolean(payload.creditUnlimited) } : {}),
        company_name: String(payload.companyName || '').trim(),
        tax_number: String(payload.taxNumber || '').trim(),
        metadata: metaToSave ? JSON.stringify(metaToSave) : null,
        updated_at: sql`NOW()`,
      })
      .where('id', '=', id)
      .where(this.tenantPredicate(actor))
      .execute();

    await this.audit.log('تعديل عميل', `تم تحديث العميل #${id} بواسطة ${actor.username}`, actor);
    const listing = await this.listCustomers({}, actor);
    // The duplicate check runs only when the phone actually changed:
    // an edit that keeps the existing phone must not newly warn about
    // a duplicate the customer already had. A format warning wins
    // over a duplicate warning.
    const duplicate = phoneChanged ? await this.findCustomerByPhone(phone, actor, id) : null;
    return {
      ok: true,
      customers: listing.customers,
      ...(phoneWarning
        ? { phoneWarning }
        : duplicate
          ? { phoneWarning: this.buildDuplicatePhoneWarning(duplicate) }
          : {}),
    };
  }

  async deleteCustomer(id: number, actor: AuthContext): Promise<Record<string, unknown>> {
    const restrictedRepId = await resolveRestrictedRepId(this.db, this.tenantId(actor), actor);
    if (restrictedRepId !== null) {
      throw new AppError('غير مصرح للمندوب بحذف أو تعطيل العملاء', 'REP_CUSTOMER_DELETE_FORBIDDEN', 403);
    }
    const customer = await this.db
      .selectFrom('customers')
      .select(['id', 'balance', 'store_credit_balance'])
      .where('id', '=', id)
      .where('is_active', '=', true)
      .where(this.tenantPredicate(actor))
      .executeTakeFirst();

    if (!customer) throw new AppError('Customer not found', 'CUSTOMER_NOT_FOUND', 404);
    if (Math.abs(Number(customer.balance || 0)) > 0.0001)
      throw new AppError('Customer has outstanding balance', 'CUSTOMER_HAS_BALANCE', 400);
    if (Math.abs(Number(customer.store_credit_balance || 0)) > 0.0001)
      throw new AppError('Customer has store credit balance', 'CUSTOMER_HAS_CREDIT', 400);

    const [salesCount, paymentCount, ledgerCount] = await Promise.all([
      this.db
        .selectFrom('sales')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('customer_id', '=', id)
        .where(this.tenantPredicate(actor))
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom('customer_payments')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('customer_id', '=', id)
        .where(this.tenantPredicate(actor))
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom('customer_ledger')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('customer_id', '=', id)
        .where(this.tenantPredicate(actor))
        .executeTakeFirstOrThrow(),
    ]);

    if (Number(salesCount.count || 0) || Number(paymentCount.count || 0) || Number(ledgerCount.count || 0)) {
      throw new AppError('Customer has financial history and cannot be deleted', 'CUSTOMER_HAS_HISTORY', 400);
    }

    await this.db
      .deleteFrom('product_customer_prices')
      .where('customer_id', '=', id)
      .where(this.tenantPredicate(actor))
      .execute();
    await this.db
      .updateTable('customers')
      .set({ is_active: false, updated_at: sql`NOW()` })
      .where('id', '=', id)
      .where(this.tenantPredicate(actor))
      .execute();
    await this.audit.log('حذف عميل', `تم تعطيل العميل #${id} بواسطة ${actor.username}`, actor);

    const listing = await this.listCustomers({}, actor);
    return { ok: true, customers: listing.customers };
  }
}

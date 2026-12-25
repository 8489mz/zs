/**
 * DeliveryRepsAdminService — slice S1 of the delivery-reps split.
 * Pure move of the four admin methods from DeliveryRepsService: list,
 * create, update, remove. No behavior change: bodies are byte-identical
 * apart from trailing whitespace stripped on moved lines.
 * Deps: database + audit + the two kernel helpers, bound from the facade
 * and stored under their original names, plus the S0 pin helpers used
 * by update. The facade keeps thin public delegates with the original
 * signatures.
 */

import { Injectable } from '@nestjs/common';
import { Kysely, sql } from '../../database/kysely';
import { type RawBuilder } from 'kysely';
import { AuditService } from '../../core/audit/audit.service';
import { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { AppError } from '../../common/errors/app-error';
import { Database } from '../../database/database.types';
import { UpsertDeliveryRepDto } from './dto/upsert-delivery-rep.dto';
import { createPasswordRecord } from '../../core/auth/utils/password-hasher';
import { assertSecurePasscode } from '../../core/auth/utils/password-policy';
import { parseMetadata, repPinVersion, withPinVersion } from './delivery-reps.helpers';
import { phoneIdentifiersMatch } from '../../common/utils/rep-linked-user.util';

const REP_DISCOUNT_FLAG_KEYS = ['can_give_discount', 'can_give_invoice_discount', 'max_discount_percent'] as const;

function parseRepPermissionsObject(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? { ...(parsed as Record<string, unknown>) } : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {};
}

export interface DeliveryRepsAdminDeps {
  db: Kysely<Database>;
  audit: AuditService;
  tenantPredicate: (actor: AuthContext) => RawBuilder<boolean>;
  tenantFields: (actor: AuthContext) => { tenant_id: string; account_id: string };
}

@Injectable()
export class DeliveryRepsAdminService {
  private readonly db: Kysely<Database>;
  private readonly audit: AuditService;
  private readonly tenantPredicate: (actor: AuthContext) => RawBuilder<boolean>;
  private readonly tenantFields: (actor: AuthContext) => { tenant_id: string; account_id: string };

  constructor(deps: DeliveryRepsAdminDeps) {
    this.db = deps.db;
    this.audit = deps.audit;
    this.tenantPredicate = deps.tenantPredicate;
    this.tenantFields = deps.tenantFields;
  }

  /**
   * Van Package 4 slice B (P1-46): field-level identity gates. The
   * route only requires 'deliveryReps', so without these a plain
   * deliveryReps holder could reset any rep's PIN, change his phone
   * (the rep<->login identity link), or grant himself discount /
   * credit flags. pinCode, phone and permissions changes require
   * deliveryRepsAdmin (or admin); DISCOUNT flag changes are admin
   * role only. Unchanged round-tripped values are not changes.
   */
  private assertRepIdentityFieldGate(actor: AuthContext, changedFields: string[]): void {
    if (!changedFields.length) return;
    const perms = Array.isArray(actor.permissions) ? actor.permissions : [];
    const isAdmin = ['owner', 'admin', 'super_admin'].includes(String(actor.role || '')) || perms.includes('*');
    if (changedFields.some((field) => REP_DISCOUNT_FLAG_KEYS.includes(field as never)) && !isAdmin) {
      throw new AppError(
        'تعديل صلاحيات الخصم للمندوب (can_give_discount / can_give_invoice_discount / max_discount_percent) متاح للإدارة فقط',
        'REP_DISCOUNT_FLAGS_ADMIN_ONLY',
        403,
      );
    }
    if (!isAdmin && !perms.includes('deliveryRepsAdmin')) {
      throw new AppError(
        `تعديل ${changedFields.join('، ')} للمندوب يتطلب صلاحية إشراف الفان (deliveryRepsAdmin)`,
        'REP_IDENTITY_FIELD_FORBIDDEN',
        403,
      );
    }
  }

  /**
   * Duplicate rep phone refuses with a named error: the phone is the
   * rep identity link, and two reps sharing it make every
   * phone-matched resolution ambiguous. A phone that matches a login
   * user is the DESIGNED link, so it is warned explicitly in the
   * response instead of refused.
   */
  private async assertRepPhoneNotDuplicated(
    actor: AuthContext,
    phone: string | null | undefined,
    excludeRepId?: number,
  ): Promise<string | undefined> {
    const trimmed = String(phone || '').trim();
    if (!trimmed) return undefined;
    const tenantId = this.tenantFields(actor).tenant_id;
    const reps = await this.db
      .selectFrom('delivery_representatives')
      .select(['id', 'name', 'phone'])
      .where('tenant_id', '=', tenantId)
      .execute();
    const duplicate = (reps || []).find(
      (rep: any) => Number(rep.id) !== Number(excludeRepId || 0) && phoneIdentifiersMatch(rep.phone, trimmed),
    );
    if (duplicate) {
      throw new AppError(
        `رقم الهاتف مسجل بالفعل للمندوب "${duplicate.name}" (#${duplicate.id})؛ رقم هاتف المندوب هو رابط هويته ولا يمكن تكراره`,
        'REP_PHONE_DUPLICATE',
        409,
      );
    }
    const users = await this.db
      .selectFrom('users')
      .select(['id', 'username', 'phone'])
      .where('tenant_id', '=', tenantId)
      .execute()
      .catch(() => []);
    const linked = (users || []).find(
      (user: any) => phoneIdentifiersMatch(user.phone, trimmed) || phoneIdentifiersMatch(user.username, trimmed),
    );
    return linked
      ? `تنبيه: رقم هاتف المندوب مرتبط بحساب دخول "${linked.username}" — هذا هو رابط الهوية المقصود بين المندوب وحسابه`
      : undefined;
  }

  /** Validates a rep home-branch assignment against the tenant. */
  private async resolveRepBranchId(
    actor: AuthContext,
    branchId: number | null | undefined,
  ): Promise<number | null | undefined> {
    if (branchId === undefined) return undefined;
    if (branchId === null) return null;
    const id = Number(branchId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new AppError('فرع المندوب غير صالح', 'REP_BRANCH_INVALID', 400);
    }
    const branch = await this.db
      .selectFrom('branches')
      .select(['id'])
      .where('id', '=', id)
      .where('tenant_id', '=', this.tenantFields(actor).tenant_id)
      .executeTakeFirst();
    if (!branch) {
      throw new AppError(
        `الفرع رقم #${id} غير موجود في هذه المنشأة؛ لا يمكن ربط المندوب به`,
        'REP_BRANCH_INVALID',
        400,
      );
    }
    return id;
  }

  async list(actor: AuthContext): Promise<Record<string, unknown>> {
    const tenantId = this.tenantFields(actor).tenant_id;
    const reps = await this.db
      .selectFrom('delivery_representatives as dr')
      .selectAll('dr')
      .select([
        sql<string | null>`coalesce(
          (SELECT fv.plate_number
           FROM fleet_vehicle_drivers fvd
           JOIN fleet_vehicles fv ON fv.id = fvd.vehicle_id AND fv.tenant_id = fvd.tenant_id
           WHERE fvd.rep_id = dr.id AND fvd.tenant_id = dr.tenant_id AND fv.tenant_id = ${tenantId} AND fvd.is_active = true
           ORDER BY fvd.id DESC LIMIT 1),
          (SELECT fv2.plate_number
           FROM fleet_vehicles fv2
           WHERE fv2.assigned_rep_id = dr.id AND fv2.tenant_id = dr.tenant_id AND fv2.tenant_id = ${tenantId}
           ORDER BY fv2.id DESC LIMIT 1),
          dr.vehicle_plate
        )`.as('vehicle_plate'),
        sql<number | null>`coalesce(
          (SELECT fv.van_location_id
           FROM fleet_vehicle_drivers fvd
           JOIN fleet_vehicles fv ON fv.id = fvd.vehicle_id AND fv.tenant_id = fvd.tenant_id
           WHERE fvd.rep_id = dr.id AND fvd.tenant_id = dr.tenant_id AND fv.tenant_id = ${tenantId} AND fvd.is_active = true
           ORDER BY fvd.id DESC LIMIT 1),
          (SELECT fv2.van_location_id
           FROM fleet_vehicles fv2
           WHERE fv2.assigned_rep_id = dr.id AND fv2.tenant_id = dr.tenant_id AND fv2.tenant_id = ${tenantId}
           ORDER BY fv2.id DESC LIMIT 1),
          dr.van_location_id
        )`.as('van_location_id'),
        sql<string | null>`(
          SELECT fvd.shift_name
          FROM fleet_vehicle_drivers fvd
          WHERE fvd.rep_id = dr.id AND fvd.tenant_id = dr.tenant_id AND fvd.tenant_id = ${tenantId} AND fvd.is_active = true
          ORDER BY fvd.id DESC LIMIT 1
        )`.as('shift_name'),
      ])
      .where(this.tenantPredicate(actor))
      .orderBy('dr.is_active', 'desc')
      .orderBy('dr.name', 'asc')
      .execute();

    const custodyByRep = new Map<number, { unsettledCash: number; unsettledCount: number }>();
    if (reps.length > 0) {
      try {
        const agg = await sql<{ rep_id: number; unsettled_cash: string | number; unsettled_count: string | number }>`
          SELECT s.delivery_rep_id AS rep_id,
                 COALESCE(SUM(GREATEST(0, COALESCE(s.total, 0) - COALESCE(s.paid_amount, 0))), 0) AS unsettled_cash,
                 COUNT(*) AS unsettled_count
          FROM sales s
          WHERE s.tenant_id = ${tenantId}
            AND s.delivery_rep_id IS NOT NULL
            AND s.status != 'cancelled'
            AND COALESCE((to_jsonb(s)->>'driver_cash_settled')::boolean, false) = false
            AND COALESCE(to_jsonb(s)->>'delivery_status', '') != 'settled'
            AND COALESCE(to_jsonb(s)->>'collection_status', '') != 'prepaid_online'
            AND NOT EXISTS (
              SELECT 1 FROM van_sales_trips vt
              WHERE vt.id = s.van_trip_id AND vt.tenant_id = s.tenant_id AND vt.status = 'settled'
            )
          GROUP BY s.delivery_rep_id
        `.execute(this.db);
        for (const row of agg.rows) {
          custodyByRep.set(Number(row.rep_id), {
            unsettledCash: Number(row.unsettled_cash || 0),
            unsettledCount: Number(row.unsettled_count || 0),
          });
        }
      } catch (err: unknown) {
        const code = (err as { code?: string })?.code;
        if (code !== '42P01' && code !== '42703') throw err;
      }
    }

    const sanitized = reps.map((r) => {
      const { pin_hash, pin_salt, ...rest } = r;
      const custody = custodyByRep.get(Number(r.id)) || { unsettledCash: 0, unsettledCount: 0 };
      return {
        ...rest,
        unsettled_cod_cash: custody.unsettledCash,
        unsettled_orders_count: custody.unsettledCount,
        // حالة وجود الرمز فقط كقيمة منطقية دون تسريب التجزئة (البند O20)
        has_pin: Boolean(pin_hash),
      };
    });

    return { ok: true, deliveryReps: sanitized };
  }

  async create(payload: UpsertDeliveryRepDto, actor: AuthContext): Promise<Record<string, unknown>> {
    const name = String(payload.name || '').trim();
    if (!name) throw new AppError('Name is required', 'NAME_REQUIRED', 400);

    // الرمز يُجزَّأ قبل الكتابة — لا يُخزَّن نصاً صريحاً (البند O20)
    if (payload.pinCode) {
      assertSecurePasscode(String(payload.pinCode), { phone: payload.phone });
    }
    const createPinRecord = payload.pinCode ? await createPasswordRecord(String(payload.pinCode)) : null;

    const isVanRep =
      payload.isVanRep !== undefined
        ? Boolean(payload.isVanRep)
        : payload.repType === 'van' || payload.repType === 'both';
    const repType = payload.repType || (isVanRep ? 'van' : 'delivery');

    const defaultPermissions = {
      can_edit_routes: false,
      can_add_customers: true,
      require_gps_on_visit: true,
      // Per-line discount default-on (explicit false stays off);
      // the tenant cap still binds the amount for every rep.
      can_give_discount: true,
      // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: per-line only by
      // default — the invoice channel needs an explicit grant at rep
      // creation (UpsertDeliveryRepModal). max_discount_percent is
      // stored inert: the tenant cap governs enforcement.
      can_give_invoice_discount: false,
      max_discount_percent: 0,
      can_sell_over_credit_limit: false,
      can_collect_cash: true,
    };
    const permissions = payload.permissions ? { ...defaultPermissions, ...payload.permissions } : defaultPermissions;

    // Van Package 4 slice B (P1-46): discount flags are admin-only
    // on create too (a deliveryReps holder minting a rep must not
    // grant discount authority); the pinCode/phone/permissions
    // field gate itself is the PUT rule below.
    const createChangedFields: string[] = [];
    if (payload.permissions !== undefined) {
      for (const key of REP_DISCOUNT_FLAG_KEYS) {
        if ((permissions as Record<string, unknown>)[key] !== (defaultPermissions as Record<string, unknown>)[key]) {
          createChangedFields.push(key);
        }
      }
    }
    this.assertRepIdentityFieldGate(actor, createChangedFields);
    const phoneLinkWarning = await this.assertRepPhoneNotDuplicated(actor, payload.phone);
    const branchId = await this.resolveRepBranchId(actor, payload.branchId);

    const [inserted] = await this.db
      .insertInto('delivery_representatives')
      .values({
        name,
        phone: payload.phone || null,
        full_name: payload.fullName || null,
        national_id: payload.nationalId || null,
        address: payload.address || null,
        vehicle_plate: payload.vehiclePlate || null,
        pin_hash: createPinRecord?.hash ?? null,
        pin_salt: createPinRecord?.salt ?? null,
        rep_type: repType,
        is_van_rep: isVanRep,
        is_active: payload.isActive !== false,
        ...(payload.maxCashCustodyLimit !== undefined && payload.maxCashCustodyLimit !== null
          ? { max_cash_custody_limit: Number(payload.maxCashCustodyLimit) }
          : {}),
        ...(branchId !== undefined ? { branch_id: branchId } : {}),
        permissions: permissions,
        // M14: مندوب جديد يبدأ بنسخة PIN رقم 0 — لا رموز صادرة قبله أصلاً.
        metadata: { ...((payload.metadata || {}) as Record<string, any>), pin_version: 0 },
        ...this.tenantFields(actor),
      })
      .returning(['id'])
      .execute();

    await this.audit.log('إضافة مندوب توصيل', `تم إضافة المندوب ${name} (${repType}) بواسطة ${actor.username}`, actor);
    const created = await this.list(actor);
    return phoneLinkWarning ? { ...created, phoneLinkWarning } : created;
  }

  async update(id: number, payload: UpsertDeliveryRepDto, actor: AuthContext): Promise<Record<string, unknown>> {
    const name = String(payload.name || '').trim();
    if (!name) throw new AppError('Name is required', 'NAME_REQUIRED', 400);

    const existing = await this.db
      .selectFrom('delivery_representatives')
      .select(['id', 'name', 'permissions', 'phone', 'metadata', 'branch_id', 'is_active', 'rep_type', 'is_van_rep'])
      .where('id', '=', id)
      .where(this.tenantPredicate(actor))
      .executeTakeFirst();
    if (!existing) throw new AppError('Delivery representative not found', 'NOT_FOUND', 404);

    if (payload.pinCode) {
      assertSecurePasscode(String(payload.pinCode), { phone: payload.phone || existing.phone || undefined });
    }
    const updatePinRecord = payload.pinCode ? await createPasswordRecord(String(payload.pinCode)) : null;

    // M14: تغيير PIN من مسار الإدارة يرفع نسخة الـPIN أيضاً — وإلا بقيت
    // الرموز الصادرة تحت الـPIN القديم صالحة 30 يوماً. دمج metadata
    // يحفظ النسخة حتى لو أرسل المتصل metadata كاملة بدونها.
    const currentPinVersion = repPinVersion(existing.metadata);
    const nextPinVersion = updatePinRecord ? currentPinVersion + 1 : currentPinVersion;
    const mergedMetadata =
      updatePinRecord || payload.metadata !== undefined
        ? withPinVersion(
            payload.metadata !== undefined
              ? { ...parseMetadata(existing.metadata), ...(payload.metadata as Record<string, any>) }
              : existing.metadata,
            nextPinVersion,
          )
        : undefined;

    const isVanRep =
      payload.isVanRep !== undefined
        ? Boolean(payload.isVanRep)
        : payload.repType
          ? payload.repType === 'van' || payload.repType === 'both'
          : undefined;

    let mergedPermissions: any = undefined;
    if (payload.permissions !== undefined) {
      let currentPerms: any = {};
      if (typeof existing.permissions === 'string') {
        try {
          currentPerms = JSON.parse(existing.permissions);
        } catch {
          currentPerms = {};
        }
      } else if (existing.permissions && typeof existing.permissions === 'object') {
        currentPerms = existing.permissions;
      }
      mergedPermissions = { ...currentPerms, ...payload.permissions };
    }

    // Van Package 4 slice B (P1-46): field-level gates on ACTUAL
    // changes. pinCode presence is a change; phone compares by the
    // unified identity match; permissions compare per key (discount
    // keys named separately for the admin-only gate); branchId is an
    // assignment change. The audit below names every changed field.
    const changedFields: string[] = [];
    if (name !== String((existing as any).name || '')) changedFields.push('name');
    if (payload.pinCode) changedFields.push('pinCode');
    const phoneChanged = payload.phone !== undefined && !phoneIdentifiersMatch(existing.phone, payload.phone || '');
    if (phoneChanged) changedFields.push('phone');
    if (mergedPermissions !== undefined) {
      const currentPerms = parseRepPermissionsObject(existing.permissions);
      for (const key of Object.keys(mergedPermissions)) {
        if (JSON.stringify(mergedPermissions[key]) !== JSON.stringify(currentPerms[key])) {
          changedFields.push(
            key === 'can_give_discount' || key === 'can_give_invoice_discount' || key === 'max_discount_percent'
              ? key
              : 'permissions',
          );
        }
      }
    }
    const branchId = await this.resolveRepBranchId(actor, payload.branchId);
    if (branchId !== undefined && Number(branchId || 0) !== Number((existing as any).branch_id || 0)) {
      changedFields.push('branchId');
    }
    if (payload.isActive !== undefined && payload.isActive !== (existing as any).is_active)
      changedFields.push('isActive');
    const identityChangedFields = changedFields.filter(
      (field) =>
        field === 'pinCode' ||
        field === 'phone' ||
        field === 'permissions' ||
        field === 'branchId' ||
        (REP_DISCOUNT_FLAG_KEYS as readonly string[]).includes(field),
    );
    this.assertRepIdentityFieldGate(actor, identityChangedFields);
    const phoneLinkWarning = phoneChanged
      ? await this.assertRepPhoneNotDuplicated(actor, payload.phone, id)
      : undefined;

    await this.db
      .updateTable('delivery_representatives')
      .set({
        name,
        // Phone preserved on absence — an omitted phone never wipes
        // the rep's identity link.
        phone: payload.phone !== undefined ? payload.phone || null : undefined,
        full_name: payload.fullName !== undefined ? payload.fullName || null : undefined,
        national_id: payload.nationalId !== undefined ? payload.nationalId || null : undefined,
        address: payload.address !== undefined ? payload.address || null : undefined,
        vehicle_plate: payload.vehiclePlate !== undefined ? payload.vehiclePlate || null : undefined,
        pin_hash: updatePinRecord ? updatePinRecord.hash : undefined,
        pin_salt: updatePinRecord ? updatePinRecord.salt : undefined,
        rep_type: payload.repType !== undefined ? payload.repType : undefined,
        is_van_rep: isVanRep !== undefined ? isVanRep : undefined,
        is_active: payload.isActive !== undefined ? payload.isActive : undefined,
        max_cash_custody_limit:
          payload.maxCashCustodyLimit !== undefined
            ? payload.maxCashCustodyLimit === null
              ? null
              : Number(payload.maxCashCustodyLimit)
            : undefined,
        ...(branchId !== undefined ? { branch_id: branchId } : {}),
        ...(mergedPermissions !== undefined ? { permissions: mergedPermissions } : {}),
        ...(mergedMetadata !== undefined ? { metadata: mergedMetadata } : {}),
        updated_at: sql`NOW()`,
      })
      .where('id', '=', id)
      .where(this.tenantPredicate(actor))
      .execute();

    await this.audit.log(
      'تعديل مندوب توصيل',
      `تم تعديل المندوب #${id} بواسطة ${actor.username} — الحقول المعدلة: ${changedFields.length ? Array.from(new Set(changedFields)).join('، ') : 'لا تغيير فعلي'}`,
      actor,
    );
    const updated = await this.list(actor);
    return phoneLinkWarning ? { ...updated, phoneLinkWarning } : updated;
  }

  async remove(id: number, actor: AuthContext): Promise<Record<string, unknown>> {
    const existing = await this.db
      .selectFrom('delivery_representatives')
      .select(['id'])
      .where('id', '=', id)
      .where(this.tenantPredicate(actor))
      .executeTakeFirst();
    if (!existing) throw new AppError('Delivery representative not found', 'NOT_FOUND', 404);

    await this.db
      .updateTable('delivery_representatives')
      .set({ is_active: false, updated_at: sql`NOW()` })
      .where('id', '=', id)
      .where(this.tenantPredicate(actor))
      .execute();

    await this.audit.log('حذف مندوب توصيل', `تم تعطيل المندوب #${id} بواسطة ${actor.username}`, actor);
    return this.list(actor);
  }
}

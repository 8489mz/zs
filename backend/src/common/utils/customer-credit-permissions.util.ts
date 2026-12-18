import { AppError } from '../errors/app-error';
import {
  extractAssignedRepIdsFromMetadata,
  normalizePhoneMatchKey,
  phoneIdentifiersMatch,
} from './rep-linked-user.util';

/**
 * Van Package 4 slice B (P1-08..10): the ONE server-side authority for
 * who may set a customer's credit terms and who may assign a customer
 * to a rep, plus the tenant-scoped phone/name customer match every
 * field path shares.
 *
 * Permission model (existing keys only — no new key is invented, so
 * grant templates and the grant-subset guard keep working):
 * - Credit terms (creating a credit customer, changing credit_limit
 *   or metadata.credit_days): an admin/manager role, or the
 *   'accounting' permission, or the van supervisor key
 *   'deliveryRepsAdmin', or '*'. A plain cashier/rep creates cash
 *   customers freely (daily work is never blocked) but cannot grant
 *   credit terms.
 * - Customer-rep assignment (metadata.assigned_rep_id(s) changes): an
 *   admin/manager role, or 'deliveryRepsAdmin', or '*'. A restricted
 *   rep's own auto-assignment to himself is written by the server,
 *   never taken from his payload.
 */

export interface CustomerGateActor {
  role?: string | null;
  permissions?: string[] | null;
}

const ADMIN_ROLES = ['owner', 'admin', 'super_admin', 'manager'];

function actorPermissions(actor: CustomerGateActor | null | undefined): string[] {
  return Array.isArray(actor?.permissions) ? actor.permissions : [];
}

export function canManageCustomerCreditTerms(actor: CustomerGateActor | null | undefined): boolean {
  if (!actor) return false;
  if (ADMIN_ROLES.includes(String(actor.role || ''))) return true;
  const perms = actorPermissions(actor);
  return perms.includes('*') || perms.includes('accounting') || perms.includes('deliveryRepsAdmin');
}

export function canAssignCustomerReps(actor: CustomerGateActor | null | undefined): boolean {
  if (!actor) return false;
  if (ADMIN_ROLES.includes(String(actor.role || ''))) return true;
  const perms = actorPermissions(actor);
  return perms.includes('*') || perms.includes('deliveryRepsAdmin');
}

export function assertCanManageCustomerCreditTerms(actor: CustomerGateActor | null | undefined): void {
  if (!canManageCustomerCreditTerms(actor)) {
    throw new AppError(
      'إنشاء عميل آجل أو تعديل سقف الائتمان أو أيام الائتمان يتطلب صلاحية المحاسبة أو إشراف الفان أو الإدارة',
      'CUSTOMER_CREDIT_TERMS_FORBIDDEN',
      403,
    );
  }
}

export function assertCanAssignCustomerReps(actor: CustomerGateActor | null | undefined): void {
  if (!canAssignCustomerReps(actor)) {
    throw new AppError(
      'إسناد العميل إلى مندوب أو تغيير إسناده يتطلب صلاحية إشراف الفان (deliveryRepsAdmin) أو الإدارة',
      'CUSTOMER_REP_ASSIGNMENT_FORBIDDEN',
      403,
    );
  }
}

/** Parses customers.metadata (object, JSON string, or junk) to a plain object. */
export function parseCustomerMetadata(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? { ...(parsed as Record<string, unknown>) } : {};
    } catch {
      return {};
    }
  }
  if (raw && typeof raw === 'object') return { ...(raw as Record<string, unknown>) };
  return {};
}

/**
 * Credit days are clamped to 0..365 everywhere they are read or
 * written: a negative value would make every sale instantly overdue,
 * an absurd value (99999) would silently disable the overdue gate.
 * Missing/unparseable keeps the caller's fallback (30 by default).
 */
export function clampCreditDays(raw: unknown, fallback = 30): number {
  const fallbackClamped = Math.min(365, Math.max(0, Math.floor(Number(fallback) || 0)));
  if (raw === null || raw === undefined || raw === '') return fallbackClamped;
  const days = Number(raw);
  if (!Number.isFinite(days)) return fallbackClamped;
  return Math.min(365, Math.max(0, Math.floor(days)));
}

export function extractCreditDays(metadata: unknown): number {
  const meta = parseCustomerMetadata(metadata);
  return clampCreditDays(meta.credit_days ?? meta.credit_terms_days, 30);
}

const DRIVER_METADATA_SERVER_OWNED_KEYS = [
  'assigned_rep_id',
  'assigned_rep_ids',
  'assigned_rep_name',
  'assigned_rep_names',
  'created_by_rep_id',
  'created_by',
  'credit_days',
  'credit_terms_days',
  'credit_limit',
  'customer_code',
  'code',
];

/**
 * Driver-create metadata is caller decoration (district, route, visit
 * days, notes) — never authority. The server-owned keys are stripped
 * from the caller's object BEFORE the server values are stamped, so a
 * spread can never override the assignment, the creator, or the
 * credit terms (the old `{...server, ...body.metadata}` order let a
 * rep assign the customer to another rep, fake the creator, or grant
 * himself 99999 credit days).
 */
export function sanitizeDriverCustomerMetadata(bodyMetadata: unknown, repId: number): Record<string, unknown> {
  const caller = parseCustomerMetadata(bodyMetadata);
  for (const key of DRIVER_METADATA_SERVER_OWNED_KEYS) delete caller[key];
  return {
    ...caller,
    assigned_rep_id: Number(repId),
    assigned_rep_ids: [Number(repId)],
    created_by_rep_id: Number(repId),
  };
}

/**
 * A supervisor assignment is validated against the tenant's reps: an
 * id that does not exist in this tenant (foreign tenant, typo, stale
 * form) refuses the whole save naming the id, instead of writing a
 * dangling assignment no rep can ever serve.
 */
export async function assertAssignedRepIdsInTenant(dbConn: any, tenantId: string, repIds: number[]): Promise<void> {
  const ids = Array.from(new Set(repIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)));
  if (!ids.length) return;
  const rows = await dbConn
    .selectFrom('delivery_representatives')
    .select(['id'])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', ids)
    .execute();
  const found = new Set((rows || []).map((row: any) => Number(row.id)));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) {
    throw new AppError(
      `المندوب رقم #${missing[0]} غير موجود في هذه المنشأة؛ لا يمكن إسناد العميل إليه`,
      'CUSTOMER_REP_ASSIGNMENT_INVALID',
      400,
    );
  }
}

export interface TenantCustomerMatch {
  id: number;
  name: string;
  phone: string | null;
  address: string | null;
  metadata: unknown;
  balance: unknown;
  customer_type?: string | null;
  matchedBy: 'phone' | 'name';
}

/**
 * The ONE tenant-scoped customer match for field paths: phone first
 * (unified normalization — +20 / 0020 / 01… spellings of the same
 * number match, via normalizePhoneMatchKey/phoneIdentifiersMatch),
 * then exact name. The old paths matched the raw phone string or the
 * exact name only, so the same shop typed with a country prefix
 * duplicated, and a name-only match silently linked the rep to
 * another rep's customer.
 */
export async function findTenantCustomerByPhoneOrName(
  dbConn: any,
  tenantId: string,
  input: { phone?: string | null; name?: string | null },
): Promise<TenantCustomerMatch | null> {
  const phone = String(input.phone || '').trim();
  const name = String(input.name || '').trim();
  const columns = ['id', 'name', 'phone', 'address', 'metadata', 'balance', 'customer_type'];

  if (phone) {
    const key = normalizePhoneMatchKey(phone);
    if (key.length >= 7) {
      const variants = Array.from(
        new Set(
          [
            phone,
            key,
            key.startsWith('0') ? `+20${key.slice(1)}` : '',
            key.startsWith('0') ? `0020${key.slice(1)}` : '',
            key.startsWith('0') ? `20${key.slice(1)}` : '',
            key.startsWith('0') ? key.slice(1) : '',
          ].filter(Boolean),
        ),
      );
      const rows = await dbConn
        .selectFrom('customers')
        .select(columns)
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .where('phone', 'in', variants)
        .execute();
      const hit = (rows || []).find((row: any) => phoneIdentifiersMatch(row.phone, phone));
      if (hit) return { ...hit, matchedBy: 'phone' } as TenantCustomerMatch;
    }
  }

  if (name) {
    const row = await dbConn
      .selectFrom('customers')
      .select(columns)
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .where('name', '=', name)
      .executeTakeFirst();
    if (row) return { ...row, matchedBy: 'name' } as TenantCustomerMatch;
  }

  return null;
}

/** True when the metadata assignment set differs from the stored one. */
export function customerRepAssignmentChanged(existingMetadata: unknown, nextMetadata: unknown): boolean {
  const before = extractAssignedRepIdsFromMetadata(existingMetadata).sort((a, b) => a - b);
  const after = extractAssignedRepIdsFromMetadata(nextMetadata).sort((a, b) => a - b);
  return before.length !== after.length || before.some((id, index) => id !== after[index]);
}

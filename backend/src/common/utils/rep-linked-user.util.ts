import { AppError } from '../errors/app-error';

/**
 * Normalizes a phone/identifier string for cross-table rep <-> user matching:
 * strips punctuation/whitespace and canonicalizes Egyptian country prefixes
 * (+20 / 0020 / 201XXXXXXXXX -> 01XXXXXXXXX) so formatting differences never
 * break F12, trip attribution, discount caps, or maker-checker PIN gates.
 */
export function normalizePhoneMatchKey(raw: unknown): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/[a-zA-Z\u0600-\u06FF]/.test(trimmed)) return trimmed.toLowerCase();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0020') && digits.length >= 13) return `0${digits.slice(4)}`;
  if (digits.startsWith('20') && digits.length === 12 && digits[2] === '1') return `0${digits.slice(2)}`;
  if (digits.length === 10 && digits.startsWith('1')) return `0${digits}`;
  return digits;
}

/**
 * A rep may never register his OWN phone as a customer's phone
 * (owner Neon package 2026-12-24): that is the classic invented-
 * customer shape — the "shop" that answers on the rep's handset.
 * Every van customer-creation path refuses it with a clear Arabic
 * message, comparing normalized keys (+20 / 0020 / 01… are one
 * number, via phoneIdentifiersMatch). An empty customer phone, a
 * rep with no phone on file, or a different number all pass.
 * Tenant-scoped rep read; the caller passes its transaction
 * handle when the creation runs inside one.
 */
export async function assertCustomerPhoneIsNotRepPhone(
  db: any,
  tenantId: string,
  repId: number,
  customerPhone: unknown,
): Promise<void> {
  const phone = String(customerPhone ?? '').trim();
  if (!phone || !Number.isInteger(Number(repId)) || Number(repId) <= 0) return;
  const rep = await db
    .selectFrom('delivery_representatives')
    .select(['phone'])
    .where('id', '=', Number(repId))
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (rep?.phone && phoneIdentifiersMatch(phone, rep.phone)) {
    throw new AppError(
      'لا يمكن تسجيل رقم تليفون المندوب نفسه كرقم تليفون للعميل — اكتب رقم تليفون المحل الحقيقي',
      'CUSTOMER_PHONE_IS_REP_PHONE',
      400,
    );
  }
}

export function phoneIdentifiersMatch(a: unknown, b: unknown): boolean {
  const ta = String(a || '').trim();
  const tb = String(b || '').trim();
  if (!ta || !tb) return false;
  if (ta === tb) return true;
  const ka = normalizePhoneMatchKey(ta);
  const kb = normalizePhoneMatchKey(tb);
  return ka.length >= 7 && ka === kb;
}

/**
 * #16ii (INV-HR-REP-PIN-STATUS-RESOLVED): the rep PIN is the single
 * source of truth for whether a van rep has a PIN set — HR keeps its
 * own pin_hash column but must never report "not set" for a person
 * who has an active rep PIN. The link is the shared rep<->user phone
 * scheme: the employee's primary contact phone, the linked login
 * user's phone, or the linked login user's username, matched against
 * the phones of the tenant's reps that have a PIN set, with the same
 * normalization as phoneIdentifiersMatch. Pure matcher: the caller
 * fetches the rep phones (one query per HR read); this function only
 * matches, so a rep PIN is resolved, never written through to HR.
 */
export function employeeHasLinkedRepPin(employeeIdentifiers: Array<unknown>, repPinPhones: Array<unknown>): boolean {
  for (const identifier of employeeIdentifiers) {
    for (const repPhone of repPinPhones) {
      if (phoneIdentifiersMatch(identifier, repPhone)) return true;
    }
  }
  return false;
}

/**
 * #16ii (INV-HR-REP-PIN-STATUS-RESOLVED): phones of a tenant's reps
 * that have a PIN set. The rep row is the canonical PIN store, so HR
 * resolves PIN status through it instead of trusting
 * hr_employees.pin_hash alone. One query per HR read. A failed lookup
 * reads as "no linked rep PIN" — the HR list/profile must never fail
 * because the reps table is unavailable (rep-route-gate precedent).
 */
export async function linkedRepPinPhones(dbConn: any, tenantId: string): Promise<string[]> {
  try {
    const rows = await dbConn
      .selectFrom('delivery_representatives')
      .select('phone')
      .where('tenant_id', '=', tenantId)
      .where('pin_hash', 'is not', null)
      .where('pin_hash', '<>', '')
      .execute();
    return (rows as { phone: string | null }[]).map((r) => String(r.phone || '')).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * #16ii: the linked login users for the given employee user ids —
 * the user leg of the rep<->user link (rep.phone == users.phone OR
 * users.username). Same fault tolerance as linkedRepPinPhones: a
 * database without a users.phone column reads as "no user phone";
 * the username leg still applies from the employee row itself.
 */
export async function linkedUserPhonesById(
  dbConn: any,
  tenantId: string,
  userIds: number[],
): Promise<Map<number, { phone: string | null; username: string | null }>> {
  const byId = new Map<number, { phone: string | null; username: string | null }>();
  if (userIds.length === 0) return byId;
  try {
    const rows = await dbConn
      .selectFrom('users')
      .select(['id', 'phone', 'username'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', userIds)
      .execute();
    for (const r of rows as { id: number; phone: string | null; username: string | null }[]) {
      byId.set(Number(r.id), { phone: r.phone, username: r.username });
    }
  } catch {
    // No linked-user phones — the username leg still applies.
  }
  return byId;
}

/**
 * F12 (user decision 2026-12-02): a van rep must NEVER edit any price
 * of any product. The gate is REP IDENTITY, not a permission trim:
 * the cashier default (INV-CASHIER-DEFAULT-MAXIMAL) keeps 'products'
 * + 'canEditPrice' so a non-rep cashier (Baghdadi) can still add and
 * edit products.
 *
 * THE SCHEME (shared with resolveRepLinkedUserId in
 * delivery-reps/services/van-common.util.ts, read in reverse): a
 * delivery_representatives row is linked to a login user when
 * rep.phone == users.phone OR rep.phone == users.username, in the
 * same tenant. This function answers the reverse question — which
 * rep, if any, is THIS signed-in user? — so the product write paths
 * and the POS affordance can ask it without importing the
 * delivery-reps module (catalog->delivery-reps would be a new
 * module-boundary edge; src/common is shared, not a module).
 *
 * FAULT TOLERANCE (rep-route-gate precedent): a failed lookup reads
 * as "not a rep". A missing evidence table must never fail a sale
 * or a product save; in production both tables exist, so the gate
 * enforces on the full evidence there. The write itself still fails
 * on its own queries when the database is really down.
 */
export async function resolveRepIdForUser(
  dbConn: any,
  tenantId: string,
  userId: number | null | undefined,
): Promise<number | null> {
  try {
    if (!userId || Number(userId) <= 0) return null;
    if (!tenantId) return null;
    const user = await dbConn
      .selectFrom('users')
      .select(['phone', 'username'])
      .where('id', '=', Number(userId))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!user) return null;
    const keys = [user.phone, user.username]
      .map((value) => String(value || '').trim())
      .filter((value) => value.length > 0);
    if (keys.length === 0) return null;
    const reps = await dbConn
      .selectFrom('delivery_representatives')
      .select(['id', 'phone'])
      .where('tenant_id', '=', tenantId)
      .execute();
    const rep = (reps || []).find((row: any) => keys.some((key) => phoneIdentifiersMatch(row?.phone, key)));
    return rep ? Number(rep.id) : null;
  } catch {
    return null;
  }
}

export function isAdminOrVanSupervisor(
  auth: { role?: string | null; permissions?: string[] | null } | null | undefined,
): boolean {
  if (!auth) return false;
  if (auth.role === 'admin' || auth.role === 'super_admin') return true;
  const perms = Array.isArray(auth.permissions) ? auth.permissions : [];
  return perms.includes('deliveryRepsAdmin') || perms.includes('*');
}

/**
 * Returns the actor's linked rep ID when the actor is a non-supervisor linked rep
 * whose reads/writes must be isolated to their own scope; returns null for admins,
 * van supervisors (deliveryRepsAdmin), and non-rep cashiers.
 */
export async function resolveRestrictedRepId(
  dbConn: any,
  tenantId: string,
  auth: { userId?: number | null; role?: string | null; permissions?: string[] | null } | null | undefined,
): Promise<number | null> {
  if (!auth || isAdminOrVanSupervisor(auth)) return null;
  return resolveRepIdForUser(dbConn, tenantId, auth.userId);
}

/**
 * Hard F12 identity gate for catalog / price-list write endpoints:
 * any user linked to a delivery_representatives row in the same tenant is blocked
 * from mutating products, fashion groups, archives, or price lists regardless of
 * default cashier permissions ('products' / 'canEditPrice').
 */
export async function assertActorIsNotLinkedRep(
  dbConn: any,
  tenantId: string,
  auth: { userId?: number | null } | null | undefined,
  code = 'REP_PRODUCT_EDIT_FORBIDDEN',
  message = 'المندوب لا يمكنه إضافة أو تعديل الأصناف أو أسعارها.',
): Promise<void> {
  const linkedRepId = await resolveRepIdForUser(dbConn, tenantId, auth?.userId);
  if (linkedRepId !== null) {
    throw new AppError(message, code, 403);
  }
}

export function extractAssignedRepIdsFromMetadata(metadata: unknown): number[] {
  let metaObj: Record<string, unknown> | null = null;
  if (typeof metadata === 'string') {
    try {
      const parsed = JSON.parse(metadata);
      if (parsed && typeof parsed === 'object') metaObj = parsed as Record<string, unknown>;
    } catch {
      return [];
    }
  } else if (metadata && typeof metadata === 'object') {
    metaObj = metadata as Record<string, unknown>;
  }
  if (!metaObj) return [];
  const ids = new Set<number>();
  if (Array.isArray(metaObj.assigned_rep_ids)) {
    for (const raw of metaObj.assigned_rep_ids) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) ids.add(n);
    }
  }
  if (metaObj.assigned_rep_id !== undefined && metaObj.assigned_rep_id !== null) {
    const single = Number(metaObj.assigned_rep_id);
    if (Number.isFinite(single) && single > 0) ids.add(single);
  }
  return Array.from(ids);
}

/**
 * Resolves the complete set of customer IDs a linked rep is permitted to view/touch
 * (matching INV-REP-SCOPED-CUSTOMER-READS): explicitly assigned in customers.metadata
 * (assigned_rep_id / assigned_rep_ids) OR previously served by the rep via sales,
 * van_field_visits, sales_orders, or customer_payments.
 */
export async function listRepScopedCustomerIds(dbConn: any, tenantId: string, repId: number): Promise<Set<number>> {
  const allowed = new Set<number>();
  if (!dbConn || !tenantId || !Number.isFinite(repId) || repId <= 0) return allowed;

  try {
    const customerRows = await dbConn
      .selectFrom('customers')
      .select(['id', 'metadata'])
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .execute();
    for (const row of customerRows || []) {
      const cid = Number(row.id);
      if (cid > 0 && extractAssignedRepIdsFromMetadata(row.metadata).includes(repId)) {
        allowed.add(cid);
      }
    }
  } catch {
    // Minimal harness without metadata column — fall through to transaction tables
  }

  const optionalLookups: Array<() => Promise<Array<{ customer_id?: unknown }>>> = [
    () =>
      dbConn
        .selectFrom('sales')
        .select(['customer_id'])
        .distinct()
        .where('tenant_id', '=', tenantId)
        .where('delivery_rep_id', '=', repId)
        .where('customer_id', 'is not', null)
        .execute(),
    () =>
      dbConn
        .selectFrom('van_field_visits')
        .select(['customer_id'])
        .distinct()
        .where('tenant_id', '=', tenantId)
        .where('rep_id', '=', repId)
        .where('customer_id', 'is not', null)
        .execute(),
    () =>
      dbConn
        .selectFrom('sales_orders')
        .select(['customer_id'])
        .distinct()
        .where('tenant_id', '=', tenantId)
        .where('rep_id', '=', repId)
        .where('customer_id', 'is not', null)
        .execute(),
    () =>
      dbConn
        .selectFrom('customer_payments')
        .select(['customer_id'])
        .distinct()
        .where('tenant_id', '=', tenantId)
        .where('rep_id', '=', repId)
        .where('customer_id', 'is not', null)
        .execute(),
  ];

  for (const runLookup of optionalLookups) {
    try {
      const rows = await runLookup();
      for (const r of rows || []) {
        const cid = Number(r.customer_id);
        if (Number.isFinite(cid) && cid > 0) allowed.add(cid);
      }
    } catch {
      // Optional table/column absent in minimal schema — skip cleanly
    }
  }

  return allowed;
}

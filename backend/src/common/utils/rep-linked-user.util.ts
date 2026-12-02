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
    const rep = await dbConn
      .selectFrom('delivery_representatives')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('phone', 'in', keys)
      .executeTakeFirst();
    return rep ? Number(rep.id) : null;
  } catch {
    return null;
  }
}

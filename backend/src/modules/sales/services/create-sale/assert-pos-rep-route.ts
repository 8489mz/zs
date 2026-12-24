import type { Kysely } from '../../../../database/kysely';
import type { Database } from '../../../../database/database.types';
import type { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import type { SalesAuthorizationService } from '../sales-authorization.service';
import { assertRepRouteForSale, type RepRouteGateResult } from '../../../../common/utils/rep-route-gate';

/**
 * F3 (trial problem 3, 2026-11-21, test10k): the POS side of the
 * route gate. Owner decision 2026-12-24: a rep sale to a customer
 * served by a DIFFERENT rep no longer blocks and needs no manager
 * PIN (the assigned rep may be sick at home) — the shared predicate
 * reports crossRep so the sale is visible to management, and the
 * sale posts. Admin sellers pass silently, as before.
 */
export async function assertPosRepRouteForSale(
  db: Kysely<Database>,
  params: {
    tenantId: string;
    repId: number;
    customerId: number;
    managerPin?: string | null;
    auth: AuthContext;
    authz: SalesAuthorizationService;
  },
): Promise<RepRouteGateResult> {
  const { tenantId, repId, customerId, auth, authz } = params;
  const isAdminSeller = auth.role === 'admin' || auth.role === 'super_admin';
  if (isAdminSeller || authz.hasPermission(auth, '*')) {
    return { crossRep: false, servingRepIds: [] };
  }
  return assertRepRouteForSale(db, tenantId, repId, customerId);
}

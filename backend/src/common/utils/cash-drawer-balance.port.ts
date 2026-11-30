import type { Kysely } from '../../database/kysely';
import type { Database } from '../../database/database.types';
import type { AuthContext } from '../../core/auth/interfaces/auth-context.interface';

/**
 * Narrow cross-module port implemented by CashDrawerService and exported via
 * @Global() CashDrawerModule so Purchases, Treasury, and Returns can enforce
 * INV-DRAWER-NO-NEGATIVE-OUTFLOW without importing CashDrawerModule directly.
 */
export abstract class CashDrawerBalancePort {
  abstract computeShiftExpectedCash(shiftId: number, auth: AuthContext, queryable?: Kysely<Database>): Promise<number>;
}

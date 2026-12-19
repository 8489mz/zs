import type { AuthContext } from '../../core/auth/interfaces/auth-context.interface';

export interface InventoryAdjustmentPostingResult {
  posted: boolean;
  journalEntryId: number | null;
  hasFinancialImpact?: boolean;
}

/**
 * Shared NestJS port implemented by `InventoryAdjustmentPostingAdapter` and
 * exported from the `@Global() AccountingModule`. Lets the settings
 * demo-data reset/wipe reverse on-hand inventory value through the
 * official accounting gate (and resolve the tenant's book money
 * digits for the reversing movement row) without a settings ->
 * accounting import edge (`module-boundary.spec.ts` ratchet). The
 * queryable is the caller's transaction handle, so the reversing
 * journal commits or rolls back with the wipe itself.
 */
export abstract class InventoryAdjustmentPostingPort {
  abstract postInventoryAdjustment(
    queryable: any,
    movementId: number,
    auth: AuthContext,
  ): Promise<InventoryAdjustmentPostingResult>;

  /** Book money digits (2 or 3) for the tenant's base currency. */
  abstract tenantMoneyDigits(queryable: any, tenantId: string): Promise<2 | 3>;
}

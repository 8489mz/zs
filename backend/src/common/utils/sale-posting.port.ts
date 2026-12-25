import type { AuthContext } from '../../core/auth/interfaces/auth-context.interface';

/**
 * Shared NestJS port implemented by `SalePostingAdapter` and exported
 * from the `@Global() AccountingModule`. Lets subscription billing post
 * its sale journal through the official accounting gate without a
 * sales -> accounting import edge (`module-boundary.spec.ts` ratchet).
 * The queryable is the caller's transaction handle, so the journal
 * commits or rolls back with the subscription invoice itself.
 */
export abstract class SalePostingPort {
  abstract postSale(
    queryable: any,
    saleId: number,
    auth: AuthContext,
  ): Promise<{ posted: boolean; journalEntryId: number }>;
}

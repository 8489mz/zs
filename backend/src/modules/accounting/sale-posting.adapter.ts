import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { SalePostingPort } from '../../common/utils/sale-posting.port';
import { AccountingPostingService, type DbOrTx } from './accounting-posting.service';

/**
 * Accounting-side implementation of SalePostingPort. A separate adapter
 * (not inheritance on AccountingPostingService) so subscription billing
 * can post through the accounting gate via the common port without a
 * sales -> accounting import edge.
 */
@Injectable()
export class SalePostingAdapter extends SalePostingPort {
  constructor(private readonly accountingPosting: AccountingPostingService) {
    super();
  }

  async postSale(
    queryable: DbOrTx,
    saleId: number,
    auth: AuthContext,
  ): Promise<{ posted: boolean; journalEntryId: number }> {
    return this.accountingPosting.postSale(queryable, saleId, auth);
  }
}

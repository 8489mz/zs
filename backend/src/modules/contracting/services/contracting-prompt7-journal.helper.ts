import { AccountingPostingService } from '../../accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../accounting/accounting-tenant-foundation.service';

/**
 * Prompt 7 [X4, X5]: retention release and guarantee confiscation
 * post a real journal in the same transaction as the status change
 * (they previously flipped status with no accounting entry at all).
 * Locally-built canonical writer, the van-transfers precedent: these
 * slices receive no accountingPosting dep from the facade.
 */
let posting: AccountingPostingService | null = null;
function writer(): AccountingPostingService {
  return (posting ??= new AccountingPostingService(new AccountingTenantFoundationService()));
}

export async function postContractingPrompt7Journal(
  trx: any,
  input: {
    tenantId: string;
    sourceType: string;
    sourceId: number;
    description: string;
    amount: number;
    debitCode: string;
    creditCode: string;
    createdBy?: number | string | null;
  },
): Promise<number> {
  const w = writer();
  const debitAccount = await w.resolveSystemAccountByCode(trx, input.tenantId, input.debitCode);
  const creditAccount = await w.resolveSystemAccountByCode(trx, input.tenantId, input.creditCode);
  return w.postDomainJournal(trx, {
    tenantId: input.tenantId,
    accountId: input.tenantId,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    entryDate: new Date(),
    description: input.description,
    createdBy: input.createdBy ?? null,
    lines: [
      {
        accountId: debitAccount,
        description: input.description,
        debit: input.amount,
        credit: 0,
        partnerType: 'none',
        partnerId: null,
      },
      {
        accountId: creditAccount,
        description: input.description,
        debit: 0,
        credit: input.amount,
        partnerType: 'none',
        partnerId: null,
      },
    ],
  });
}

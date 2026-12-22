import { AccountingPostingService } from '../accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../accounting/accounting-tenant-foundation.service';

/** Prompt 7 [X8]: agent-settlement approval posts a real journal. */
let posting: AccountingPostingService | null = null;
export async function postMaritimePrompt7Journal(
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
  const w = (posting ??= new AccountingPostingService(new AccountingTenantFoundationService()));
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

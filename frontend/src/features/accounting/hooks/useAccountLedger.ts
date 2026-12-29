import { useQuery } from '@tanstack/react-query';
import {
  accountingApi,
  type AccountLedgerQueryParams,
  type AccountLedgerResponse,
} from '../api/accounting.api';

export type { AccountLedgerQueryParams, AccountLedgerResponse };

export function useAccountLedger(accountId: string | undefined, params: AccountLedgerQueryParams) {
  return useQuery({
    queryKey: ['accounting', 'account-ledger', accountId, params],
    queryFn: () => accountingApi.accountLedger(String(accountId), params),
    enabled: Boolean(accountId),
  });
}

export function useAccountingAccountsList() {
  return useQuery({
    queryKey: ['accounting', 'accounts'],
    queryFn: () => accountingApi.accounts(),
  });
}

export function useJournalEntryPreview(entryId: string | null) {
  return useQuery({
    queryKey: ['accounting', 'journal-entry', entryId],
    queryFn: () => accountingApi.journalEntry(String(entryId)),
    enabled: Boolean(entryId),
  });
}

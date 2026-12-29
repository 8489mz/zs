import { useQuery } from '@tanstack/react-query';
import {
  accountingApi,
  type AccountLedgerEntryRow,
  type AccountLedgerQueryParams,
  type AccountLedgerResponse,
  type JournalEntryLine,
} from '../api/accounting.api';

export type { AccountLedgerEntryRow, AccountLedgerQueryParams, AccountLedgerResponse, JournalEntryLine };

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

import { http } from '@/lib/http';

export type JournalSourceLink = {
  kind: string;
  labelAr: string;
  labelEn: string;
  route: string | null;
  entityId: number | null;
  isHistoricalUnlinked: boolean;
};

export type AccountLedgerQueryParams = {
  dateFrom?: string;
  dateTo?: string;
  branchId?: number;
  sourceType?: string;
  search?: string;
  page?: number;
  pageSize?: number;
};

export type AccountLedgerEntryRow = {
  lineId: string;
  journalEntryId: string;
  entryNo: string;
  entryDate: string;
  postedAt: string | null;
  description: string;
  lineDescription: string;
  sourceType: string;
  sourceId: string;
  sourceLink: JournalSourceLink;
  debit: number;
  credit: number;
  runningBalance: number;
  repName: string;
  costCenterName: string;
  createdByName: string;
  postedByName: string;
  reversedByEntryId: string | null;
  reversalOfEntryId: string | null;
  isReversed: boolean;
  isReversal: boolean;
};

export type AccountLedgerResponse = {
  account: {
    id: string;
    code: string;
    nameAr: string;
    nameEn: string;
    accountType: string;
    accountGroup: string;
    normalBalance: string;
    isActive: boolean;
  };
  period: {
    dateFrom: string | null;
    dateTo: string | null;
    timezone: string;
  };
  summary: {
    openingBalance: number;
    periodDebit: number;
    periodCredit: number;
    closingBalance: number;
    totalItems: number;
    sourceBreakdown: Array<{ sourceType: string; debit: number; credit: number; net: number; count: number }>;
  };
  entries: AccountLedgerEntryRow[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
};

export type JournalEntryListItem = {
  id: string;
  entryNo: string;
  entryDate: string;
  description: string;
  sourceType: string;
  sourceId: string;
  sourceLink?: JournalSourceLink;
  status: 'draft' | 'posted' | 'cancelled' | string;
  totalDebit?: number;
  reversedByEntryId?: string | null;
  reversalOfEntryId?: string | null;
  createdByName?: string;
  postedByName?: string;
  repName?: string;
  costCenterName?: string;
};

export type JournalEntryLine = {
  id: string;
  accountId: string;
  accountCode?: string;
  accountNameAr?: string;
  accountNameEn?: string;
  costCenterId?: number | null;
  costCenterCode?: string | null;
  costCenterName?: string | null;
  description: string;
  debit: number;
  credit: number;
};

export type JournalEntryDetail = {
  canReverse?: boolean;
  reversedByEntryId?: string | null;
  reversalOfEntryId?: string | null;
  id: string;
  entryNo: string;
  entryDate: string;
  description: string;
  sourceType: string;
  sourceId: string;
  sourceLink?: JournalSourceLink;
  status: 'draft' | 'posted' | 'cancelled' | string;
  createdByName?: string;
  postedByName?: string;
  cancelledByName?: string;
  lines: JournalEntryLine[];
  totals?: {
    debit: number;
    credit: number;
    balanced?: boolean;
  };
};

export function fetchAccountLedger(accountId: string, query?: AccountLedgerQueryParams): Promise<AccountLedgerResponse> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || String(value).trim() === '') continue;
    search.set(key, String(value));
  }
  const suffix = search.toString();
  return http<AccountLedgerResponse>(
    `/api/accounting/accounts/${encodeURIComponent(accountId)}/ledger${suffix ? `?${suffix}` : ''}`,
  );
}

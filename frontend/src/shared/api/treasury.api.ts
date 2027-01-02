import { http } from '@/lib/http';
import type { PaginationMeta } from '@/lib/api/contracts';
import type { ExpenseRecord, TreasuryTransaction } from '@/types/domain';
import { buildQueryString } from '@/lib/query-string';

export interface TreasuryTransactionsQueryParams {
  page?: number;
  pageSize?: number;
  search?: string;
  filter?: 'all' | 'in' | 'out' | 'expense' | 'today';
}

export interface ExpensesQueryParams {
  page?: number;
  pageSize?: number;
  search?: string;
}

interface TreasuryTransactionsResponse {
  treasury?: TreasuryTransaction[];
  pagination?: PaginationMeta;
  summary?: {
    cashIn: number;
    cashOut: number;
    net: number;
  };
}

interface ExpensesResponse {
  expenses?: ExpenseRecord[];
  pagination?: PaginationMeta;
  summary?: {
    totalItems: number;
    totalAmount: number;
  };
}

export interface TreasuryCashBankAccount {
  id: string;
  code: string;
  nameAr: string;
  nameEn: string;
  accountType: string;
  normalBalance: string;
  balance: number;
  isActive: boolean;
  flags?: {
    isCashBank?: boolean;
  };
}

export interface CreateTreasuryTransferPayload {
  fromAccountId: number;
  toAccountId: number;
  amount: number;
  requestKey: string;
  note?: string;
}

export interface CreateTreasuryTransferResponse {
  ok?: boolean;
  transferId?: number;
  journalEntryId?: number;
  idempotent?: boolean;
}

export interface OwnerDrawingRecord {
  id: string;
  direction: 'withdrawal' | 'injection';
  amount: number;
  date: string;
  cashSource: 'main_treasury' | 'bank' | 'cash_drawer';
  sourceAccountId: string;
  sourceAccountCode: string;
  sourceAccountName: string;
  cashierShiftId: string | null;
  journalEntryId: number | null;
  note: string;
  createdBy: string;
  createdAt: string;
}

export interface OwnerDrawingsListResponse {
  drawings: OwnerDrawingRecord[];
  pagination: PaginationMeta;
  summary: {
    totalWithdrawals: number;
    totalInjections: number;
    netDrawings: number;
    currentYearWithdrawals: number;
    currentYearInjections: number;
    currentYearNetDrawings: number;
    equityAccountBalance: number;
    currentYearNetProfit: number;
    priorYearsProfit: number;
    totalAvailableProfit: number;
    remainingAfterDrawings: number;
    currentYear: string;
  };
  actorOpenShift: { id: number; docNo: string; expectedCash: number } | null;
}

export interface CreateOwnerDrawingPayload {
  direction: 'withdrawal' | 'injection';
  amount: number;
  date: string;
  cashSource: 'main_treasury' | 'bank' | 'cash_drawer';
  sourceAccountId?: number;
  note?: string;
  requestKey: string;
}

export interface TreasuryReconciliationAccount {
  id: string;
  code: string;
  nameAr: string;
  nameEn: string;
  bookBalance: number;
  isDrawerAccount: boolean;
  isPhysicalCash: boolean;
  lockedByOpenShift: boolean;
}

export interface TreasuryReconciliationRecord {
  id: string;
  accountId: string;
  accountCode: string;
  accountName: string;
  bookBalance: number;
  countedBalance: number;
  variance: number;
  ownerDrawingPortion: number;
  varianceClassification: string;
  reason: string;
  journalEntryId: number | null;
  createdBy: string;
  createdAt: string;
}

export interface TreasuryReconciliationOverview {
  accounts: TreasuryReconciliationAccount[];
  openShiftCount: number;
  openShiftsExpectedCash: number;
  reconciliations: TreasuryReconciliationRecord[];
}

export interface CreateTreasuryReconciliationPayload {
  accountId: number;
  countedBalance: number;
  reason: string;
  ownerDrawingPortion?: number;
  varianceClassification?: 'cash_variance' | 'bank_fee' | 'owner_drawing' | 'adjustment_loss' | 'other_income';
  requestKey: string;
}

interface TreasuryAccountsResponse {
  accounts?: TreasuryCashBankAccount[];
}

export const treasuryApi = {
  list: async (params: TreasuryTransactionsQueryParams = {}) => {
    const response = await http<TreasuryTransactionsResponse>(`/api/treasury-transactions${buildQueryString(params as Record<string, string | number | undefined | null>)}`);
    return {
      rows: Array.isArray(response.treasury) ? response.treasury : [],
      pagination: response.pagination || {
        page: 1,
        pageSize: params.pageSize || 25,
        totalItems: Array.isArray(response.treasury) ? response.treasury.length : 0,
        totalPages: 1,
        rangeStart: Array.isArray(response.treasury) && response.treasury.length ? 1 : 0,
        rangeEnd: Array.isArray(response.treasury) ? response.treasury.length : 0,
      },
      summary: response.summary || { cashIn: 0, cashOut: 0, net: 0 },
    };
  },
  listAllTransactions: async (params: Omit<TreasuryTransactionsQueryParams, 'page' | 'pageSize'> = {}) => {
    const firstPage = await treasuryApi.list({ ...params, page: 1, pageSize: 100 });
    const allRows = [...firstPage.rows];
    const totalPages = firstPage.pagination?.totalPages || 1;
    for (let page = 2; page <= totalPages; page += 1) {
      const nextPage = await treasuryApi.list({ ...params, page, pageSize: 100 });
      allRows.push(...nextPage.rows);
    }
    return { rows: allRows, summary: firstPage.summary, pagination: firstPage.pagination };
  },
  expenses: async (params: ExpensesQueryParams = {}) => {
    const response = await http<ExpensesResponse>(`/api/expenses${buildQueryString(params as Record<string, string | number | undefined | null>)}`);
    return {
      rows: Array.isArray(response.expenses) ? response.expenses : [],
      pagination: response.pagination || {
        page: 1,
        pageSize: params.pageSize || 20,
        totalItems: Array.isArray(response.expenses) ? response.expenses.length : 0,
        totalPages: 1,
        rangeStart: Array.isArray(response.expenses) && response.expenses.length ? 1 : 0,
        rangeEnd: Array.isArray(response.expenses) ? response.expenses.length : 0,
      },
      summary: response.summary || { totalItems: 0, totalAmount: 0 },
    };
  },
  listAllExpenses: async (params: Omit<ExpensesQueryParams, 'page' | 'pageSize'> = {}) => {
    const firstPage = await treasuryApi.expenses({ ...params, page: 1, pageSize: 100 });
    const allRows = [...firstPage.rows];
    const totalPages = firstPage.pagination?.totalPages || 1;
    for (let page = 2; page <= totalPages; page += 1) {
      const nextPage = await treasuryApi.expenses({ ...params, page, pageSize: 100 });
      allRows.push(...nextPage.rows);
    }
    return { rows: allRows, summary: firstPage.summary, pagination: firstPage.pagination };
  },
  createExpense: (payload: unknown) => http('/api/expenses', { method: 'POST', body: JSON.stringify(payload) }),
  cancelExpense: (id: string | number, payload: { reason?: string } = {}) =>
    http(`/api/expenses/${id}/cancel`, { method: 'POST', body: JSON.stringify(payload) }),
  listCashBankAccounts: async (): Promise<TreasuryCashBankAccount[]> => {
    const response = await http<TreasuryAccountsResponse>('/api/accounting/accounts');
    const rows = Array.isArray(response.accounts) ? response.accounts : [];
    return rows
      .filter(
        (account) =>
          account?.flags?.isCashBank === true &&
          account.isActive !== false &&
          account.accountType === 'asset' &&
          account.normalBalance === 'debit',
      )
      .sort((a, b) => {
        const rank = (code: string) => (code === '1110' ? 0 : code === '1111' ? 1 : 2);
        const diff = rank(String(a.code || '')) - rank(String(b.code || ''));
        if (diff !== 0) return diff;
        return String(a.code || '').localeCompare(String(b.code || ''));
      });
  },
  createTransfer: (payload: CreateTreasuryTransferPayload) =>
    http<CreateTreasuryTransferResponse>('/api/treasury/transfers', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listOwnerDrawings: (params: { page?: number; pageSize?: number } = {}) =>
    http<OwnerDrawingsListResponse>(
      `/api/treasury/owner-drawings${buildQueryString(params as Record<string, string | number | undefined | null>)}`,
    ),
  createOwnerDrawing: (payload: CreateOwnerDrawingPayload) =>
    http<{ ok: boolean; drawingId: number; journalEntryId: number; idempotent?: boolean }>(
      '/api/treasury/owner-drawings',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  getReconciliationOverview: () => http<TreasuryReconciliationOverview>('/api/treasury/reconciliation'),
  createReconciliation: (payload: CreateTreasuryReconciliationPayload) =>
    http<{
      ok: boolean;
      reconciliationId: number;
      journalEntryId: number | null;
      bookBalance: number;
      countedBalance: number;
      variance: number;
      idempotent?: boolean;
    }>('/api/treasury/reconciliation', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};

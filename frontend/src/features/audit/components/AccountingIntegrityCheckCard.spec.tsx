import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountingIntegrityCheck, AccountingIntegrityReport } from '@/shared/api/accounting-reports';
import { AccountingIntegrityCheckCard } from '@/features/audit/components/AccountingIntegrityCheckCard';
import { ApiError } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import type { AuthUser } from '@/types/auth';

const { runAccountingIntegrityCheckMock } = vi.hoisted(() => ({
  runAccountingIntegrityCheckMock: vi.fn<() => Promise<AccountingIntegrityReport>>(),
}));

vi.mock('@/shared/api/accounting-reports', () => ({
  runAccountingIntegrityCheck: runAccountingIntegrityCheckMock,
}));

const ALL_25_CHECK_CODES = [
  'POSTED_JOURNAL_BALANCE',
  'JOURNAL_MONEY_VALID',
  'JOURNAL_TENANT_REFERENCES',
  'USER_BRANCH_TENANT',
  'BRANCH_LOCATION_TENANT_REFERENCES',
  'ACCOUNTING_SETTINGS_REFERENCES',
  'JOURNAL_PARTNER_REFERENCES',
  'CUSTOMER_LEDGER_CACHE',
  'SUPPLIER_LEDGER_CACHE',
  'CUSTOMER_GL_SUBLEDGER',
  'SUPPLIER_GL_SUBLEDGER',
  'STOCK_LOCATION_QUANTITIES',
  'INVENTORY_GL_VALUATION',
  'UNRESOLVED_POSTINGS',
  'DUPLICATE_SOURCE_POSTINGS',
  'SALE_EDIT_NET',
  'SOURCE_DOCUMENT_POSTINGS',
  'REVERSAL_LINKS',
  'PDC_CHEQUE_ACTIVE_DUPLICATES',
  'PDC_CHEQUE_JOURNAL_LINK',
  'PDC_CHEQUE_ORPHAN_JOURNALS',
  'STOCK_MOVEMENTS_LEDGER',
  'TREASURY_GL_RECONCILIATION',
  'CASHIER_SHIFTS_RECONCILIATION',
  'DOCUMENT_LINES_TOTAL',
] as const;

function makeUser(role: AuthUser['role']): AuthUser {
  return {
    id: '1',
    username: role,
    role,
    permissions: [],
    displayName: role,
    branchIds: ['1'],
    defaultBranchId: '1',
    tenantId: 'tenant-1',
  };
}

function buildReport(
  overrides: Partial<Record<string, { count: number; samples: Array<Record<string, unknown>> }>> = {},
): AccountingIntegrityReport {
  const checks: AccountingIntegrityCheck[] = ALL_25_CHECK_CODES.map((code) => ({
    code,
    count: overrides[code]?.count ?? 0,
    samples: overrides[code]?.samples ?? [],
  }));
  return {
    tenantId: 'tenant-1',
    passed: checks.every((item) => item.count === 0),
    checks,
  };
}

describe('AccountingIntegrityCheckCard', () => {
  beforeEach(() => {
    runAccountingIntegrityCheckMock.mockReset();
  });

  it('hides the card for non-admin users and never triggers the integrity API', () => {
    useAuthStore.setState({ user: makeUser('cashier') });
    const cashierView = render(<AccountingIntegrityCheckCard />);
    expect(cashierView.container.firstChild).toBeNull();
    expect(runAccountingIntegrityCheckMock).not.toHaveBeenCalled();

    cashierView.unmount();
    useAuthStore.setState({ user: null });
    const anonView = render(<AccountingIntegrityCheckCard />);
    expect(anonView.container.firstChild).toBeNull();
    expect(runAccountingIntegrityCheckMock).not.toHaveBeenCalled();
  });

  it('renders for admin and super_admin without auto-calling the API on mount', () => {
    useAuthStore.setState({ user: makeUser('admin') });
    const adminView = render(<AccountingIntegrityCheckCard />);
    expect(screen.getByRole('button', { name: 'فحص سلامة الحسابات الآن' })).toBeInTheDocument();
    expect(runAccountingIntegrityCheckMock).not.toHaveBeenCalled();
    adminView.unmount();

    useAuthStore.setState({ user: makeUser('super_admin') });
    render(<AccountingIntegrityCheckCard />);
    expect(screen.getByRole('button', { name: 'فحص سلامة الحسابات الآن' })).toBeInTheDocument();
    expect(runAccountingIntegrityCheckMock).not.toHaveBeenCalled();
  });

  it('displays healthy 25/25 status on success and keeps the 25 checks collapsible', async () => {
    useAuthStore.setState({ user: makeUser('admin') });
    runAccountingIntegrityCheckMock.mockResolvedValue(buildReport());
    const user = userEvent.setup();

    render(<AccountingIntegrityCheckCard />);
    expect(runAccountingIntegrityCheckMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'فحص سلامة الحسابات الآن' }));

    await waitFor(() => expect(runAccountingIntegrityCheckMock).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('integrity-status-badge')).toHaveTextContent('سليم — 25/25 فحص بدون انحراف');
    expect(screen.queryByText('POSTED_JOURNAL_BALANCE')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'عرض قائمة الفحوصات (25)' }));
    expect(screen.getByText('POSTED_JOURNAL_BALANCE')).toBeInTheDocument();
    expect(screen.getByText('DOCUMENT_LINES_TOTAL')).toBeInTheDocument();
  });

  it('displays deviations when passed is false and lets admins inspect check samples', async () => {
    useAuthStore.setState({ user: makeUser('super_admin') });
    runAccountingIntegrityCheckMock.mockResolvedValue(
      buildReport({
        CUSTOMER_GL_SUBLEDGER: {
          count: 2,
          samples: [
            { id: 42, balance: 1500, gl_balance: 1200 },
            { id: 77, balance: 300, gl_balance: 250 },
          ],
        },
      }),
    );
    const user = userEvent.setup();

    render(<AccountingIntegrityCheckCard />);
    await user.click(screen.getByRole('button', { name: 'فحص سلامة الحسابات الآن' }));

    await waitFor(() => expect(runAccountingIntegrityCheckMock).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('integrity-status-badge')).toHaveTextContent('تم رصد 2 انحراف');
    expect(screen.getByText('CUSTOMER_GL_SUBLEDGER')).toBeInTheDocument();
    expect(screen.getByText('مطابقة أرصدة العملاء مع حساب الأستاذ العام (1130)')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'عرض العينات (2)' }));
    expect(screen.getByText('gl_balance')).toBeInTheDocument();
    expect(screen.getByText('1500')).toBeInTheDocument();
    expect(screen.getByText('1200')).toBeInTheDocument();
    expect(screen.getByText('250')).toBeInTheDocument();
  });

  it('shows a clear Arabic permission message when the backend returns 403', async () => {
    useAuthStore.setState({ user: makeUser('admin') });
    runAccountingIntegrityCheckMock.mockRejectedValue(new ApiError('Forbidden', 403));
    const user = userEvent.setup();

    render(<AccountingIntegrityCheckCard />);
    await user.click(screen.getByRole('button', { name: 'فحص سلامة الحسابات الآن' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('ليس لديك صلاحية تنفيذ فحص سلامة الحسابات');
  });
});

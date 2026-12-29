/*
New file: frontend/src/features/hr/pages/EmployeeCreatePage.spec.tsx
Pins the visible submit error (INV-HR-EMPLOYEE-SUBMIT-ERROR-VISIBLE).

THE GAP (live careless-supervisor test 2026-12-03): creating an employee
with salary 0 — the save silently did NOTHING. The form stayed open, no
error toast. The monthly-salary gate fired, but it only called
setSubmitError, and the error box renders at the very bottom of a long
page while the Save buttons sit at the top — so from the top of the page
literally nothing visible changed.

THE RULE: every rejected submit goes through one fail() helper —
setSubmitError + toast.error + scroll the error into view + focus the
offending field — and the monthly-salary label carries a red * so the
requirement is visible before submit.

WHAT THIS PINS, driving the REAL EmployeeCreatePage (hooks mocked at the
boundary, the page / form / gate all real):
- Submitting with salary 0 (monthly, name + mobile filled, hire date
  defaulted to today) does NOT call saveEmployee, DOES toast the salary
  error, DOES show the inline error text, and DOES focus the salary
  field; the salary label shows a red *.
- Submitting with a positive salary DOES call saveEmployee with the
  salary in the payload and does NOT toast an error.
*/

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EmployeeCreatePage } from '@/features/hr/pages/EmployeeCreatePage';

// jsdom has no scrollIntoView; the page scrolls the error/field into view.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const SALARY_ZERO_MESSAGE =
  'يرجى إدخال الراتب الشهري قبل حفظ الموظف لضمان احتساب كشف المرتبات بشكل صحيح.';

const hrMocks = vi.hoisted(() => ({
  workspace: vi.fn(),
  mutations: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
  systemConfirm: vi.fn(() => Promise.resolve(true)),
}));

vi.mock('@/features/hr/hooks/useHr', () => ({
  useHrWorkspace: (...args: unknown[]) => hrMocks.workspace(...args),
  useHrMutations: (...args: unknown[]) => hrMocks.mutations(...args),
}));

vi.mock('@/shared/components/system-alert', () => ({
  toast: toastMocks,
  systemConfirm: toastMocks.systemConfirm,
}));

const saveEmployeeMock = vi.fn();

function renderPage() {
  return render(
    <MemoryRouter>
      <EmployeeCreatePage />
    </MemoryRouter>,
  );
}

function fillIdentity() {
  fireEvent.change(screen.getByPlaceholderText('الاسم الأول'), { target: { value: 'أحمد' } });
  fireEvent.change(screen.getByPlaceholderText('01xxxxxxxxx'), { target: { value: '01000000001' } });
}

function clickTopSave() {
  // The top Save button in the PageHeader — the exact button from the live
  // repro, which changed literally nothing visible on salary 0.
  fireEvent.click(screen.getAllByRole('button', { name: 'حفظ الموظف' })[0]);
}

describe('EmployeeCreatePage salary-zero submit error', () => {
  beforeEach(() => {
    hrMocks.workspace.mockReturnValue({
      departments: { data: { rows: [] } },
      jobTitles: { data: { rows: [] } },
      positions: { data: { rows: [] } },
    });
    saveEmployeeMock.mockResolvedValue({
      employees: [{ id: '42', firstName: 'أحمد', lastName: '', employeeNo: '' }],
    });
    hrMocks.mutations.mockReturnValue({
      saveEmployee: { mutateAsync: saveEmployeeMock, isPending: false },
      saveMasterData: { mutateAsync: vi.fn(), isPending: false },
    });
  });

  it('salary 0: no save, error toast + visible inline error, salary field focused', async () => {
    renderPage();
    fillIdentity();
    const salaryInput = screen.getByPlaceholderText('0.00');
    fireEvent.change(salaryInput, { target: { value: '0' } });

    clickTopSave();

    expect(saveEmployeeMock).not.toHaveBeenCalled();
    expect(toastMocks.error).toHaveBeenCalledWith(SALARY_ZERO_MESSAGE);
    await waitFor(() =>
      expect(screen.getByText(SALARY_ZERO_MESSAGE)).toBeInTheDocument(),
    );
    expect(document.activeElement).toBe(salaryInput);
    // The requirement is marked on the label itself, before submit.
    expect(screen.getByText(/الراتب الأساسي الشهري/).textContent ?? '').toContain('*');
  });

  it('positive salary: saves with the salary and toasts no error', async () => {
    renderPage();
    fillIdentity();
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '5000' } });

    clickTopSave();

    await waitFor(() => expect(saveEmployeeMock).toHaveBeenCalled());
    expect(saveEmployeeMock.mock.calls[0][0].payload.initialContractBaseSalary).toBe(5000);
    expect(toastMocks.error).not.toHaveBeenCalled();
  });
});

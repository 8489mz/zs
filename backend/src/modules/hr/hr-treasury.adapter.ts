import { Injectable } from '@nestjs/common';
import type { Transaction } from '../../database/kysely';
import { Database } from '../../database/database.types';
import { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../core/auth/utils/tenant-boundary';
import { recordTreasuryTransaction } from '../../common/utils/treasury-transaction-writer';

@Injectable()
export class HrTreasuryAdapter {
  async recordLoanDisbursement(
    db: Transaction<Database>,
    loan: { id: number; amount: number; employeeName: string; branchId: number | null; locationId: number | null },
    auth: AuthContext,
  ): Promise<void> {
    const scope = requireTenantScope(auth);
    await recordTreasuryTransaction(db, {
      txnType: 'cash_out',
      amount: -Math.abs(Number(loan.amount || 0)),
      note: `Employee advance/loan paid: ${loan.employeeName}`,
      referenceType: 'hr_employee_loan',
      referenceId: loan.id,
      branchId: loan.branchId,
      locationId: loan.locationId,
      createdBy: auth.userId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      paymentChannel: 'cash',
    });
  }

  async recordLoanRepayment(
    db: Transaction<Database>,
    repayment: {
      ledgerId: number;
      loanId: number;
      amount: number;
      employeeName: string;
      branchId: number | null;
      locationId: number | null;
    },
    auth: AuthContext,
  ): Promise<void> {
    const scope = requireTenantScope(auth);
    await recordTreasuryTransaction(db, {
      txnType: 'cash_in',
      amount: Math.abs(Number(repayment.amount || 0)),
      note: `Employee loan repayment: ${repayment.employeeName} / loan #${repayment.loanId}`,
      referenceType: 'hr_employee_loan_repayment',
      referenceId: repayment.ledgerId,
      branchId: repayment.branchId,
      locationId: repayment.locationId,
      createdBy: auth.userId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      paymentChannel: 'cash',
    });
  }

  async recordPayrollPayment(
    db: Transaction<Database>,
    payment: { runId: number; amount: number; branchId: number | null; locationId: number | null },
    auth: AuthContext,
  ): Promise<void> {
    const scope = requireTenantScope(auth);
    await recordTreasuryTransaction(db, {
      txnType: 'cash_out',
      amount: -Math.abs(Number(payment.amount || 0)),
      note: `Payroll payment for run #${payment.runId}`,
      referenceType: 'hr_payroll_payment',
      referenceId: payment.runId,
      branchId: payment.branchId,
      locationId: payment.locationId,
      createdBy: auth.userId,
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      paymentChannel: 'cash',
    });
  }
}

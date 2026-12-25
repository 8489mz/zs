import type { Transaction } from 'kysely';
import { sql } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { roundMoney, type MoneyDigits } from '../../../common/utils/money-minor-units.engine';

export type InstallmentPostingPort = {
  priorSalesReturnReceivableCredit(queryable: Transaction<Database>, tenantId: string, saleId: number): Promise<number>;
};

/*
 * INV-INSTALLMENT-SALE-LINK: an active plan and its invoice move together.
 * Every caller already holds the sale row lock (or takes it here first),
 * and installments are locked before their plan, the order payInstallment uses.
 */

function activePlans(trx: Transaction<Database>, tenantId: string, saleId: number) {
  return trx
    .selectFrom('customer_installment_plans')
    .select(['id', 'plan_number', 'down_payment', 'interest_amount'])
    .where('tenant_id', '=', tenantId)
    .where('sale_id', '=', saleId)
    .where('status', '=', 'active');
}

// Minimal harness schemas predate the installment tables (same probe as van_field_returns).
async function hasInstallmentTables(trx: Transaction<Database>): Promise<boolean> {
  const probe = await sql<{ tbl: string | null }>`
    select to_regclass('public.customer_installment_plans')::text as tbl
  `.execute(trx);
  return Boolean(probe.rows[0]?.tbl);
}

/** Locks the invoice for a new plan and returns it, refusing a second active plan. */
export async function lockSaleForNewPlan(trx: Transaction<Database>, tenantId: string, saleId: number) {
  const sale = await trx
    .selectFrom('sales')
    .select(['id', 'customer_id', 'status', 'total', 'paid_amount', 'store_credit_used'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', saleId)
    .forUpdate()
    .executeTakeFirst();
  if (sale?.status !== 'posted') {
    throw new AppError('لا يمكن تقسيط فاتورة غير مرحّلة', 'INSTALLMENT_SALE_NOT_POSTED', 409);
  }
  if (await activePlans(trx, tenantId, saleId).executeTakeFirst()) {
    throw new AppError('توجد خطة تقسيط نشطة لهذه الفاتورة بالفعل', 'INSTALLMENT_PLAN_ALREADY_EXISTS', 409);
  }
  return sale;
}

async function lockInstallmentCustomer(trx: Transaction<Database>, tenantId: string, customerId: number) {
  const customer = await trx
    .selectFrom('customers')
    .select(['id', 'balance'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', customerId)
    .forUpdate()
    .executeTakeFirst();
  if (!customer) throw new AppError('Customer not found', 'CUSTOMER_NOT_FOUND', 404);
  return customer;
}

/** A new plan finances no more than what is still owed (invoice, else customer balance). */
export async function assertPlanWithinDebt(
  trx: Transaction<Database>,
  accountingPosting: InstallmentPostingPort,
  input: {
    tenantId: string;
    customerId: number;
    lockedSale: Awaited<ReturnType<typeof lockSaleForNewPlan>> | null;
    totalAmount: number;
    digits: MoneyDigits;
  },
): Promise<void> {
  const { tenantId, lockedSale, totalAmount, digits } = input;
  const customer = await lockInstallmentCustomer(trx, tenantId, input.customerId);
  if (!lockedSale) {
    const balance = roundMoney(Number(customer.balance || 0), digits);
    if (totalAmount > balance) {
      throw new AppError(
        `مبلغ الخطة (${totalAmount}) أكبر من مديونية العميل (${balance})`,
        'INSTALLMENT_EXCEEDS_CUSTOMER_BALANCE',
        422,
      );
    }
    return;
  }
  const returnCredit = await accountingPosting.priorSalesReturnReceivableCredit(trx, tenantId, Number(lockedSale.id));
  const remaining = roundMoney(
    Number(lockedSale.total || 0) -
      Number(lockedSale.paid_amount || 0) -
      Number(lockedSale.store_credit_used || 0) -
      returnCredit,
    digits,
  );
  if (totalAmount > remaining) {
    throw new AppError(
      `مبلغ الخطة (${totalAmount}) أكبر من المتبقي على الفاتورة (${Math.max(0, remaining)})`,
      'INSTALLMENT_EXCEEDS_SALE_REMAINING',
      422,
    );
  }
}

/**
 * Same ceiling as a general customer receipt: never collect beyond the debt
 * (covers a plan whose invoice was returned or settled outside it).
 */
export async function assertInstallmentWithinDebt(
  trx: Transaction<Database>,
  tenantId: string,
  customerId: number,
  amount: number,
  digits: MoneyDigits,
): Promise<void> {
  const customer = await lockInstallmentCustomer(trx, tenantId, customerId);
  const balance = roundMoney(Number(customer.balance || 0), digits);
  if (amount > balance) {
    throw new AppError(
      `لا يمكن تحصيل مبلغ (${amount}) أكبر من مديونية العميل (${balance})`,
      'INSTALLMENT_EXCEEDS_CUSTOMER_BALANCE',
      422,
    );
  }
}

/**
 * Cancels an untouched plan (no down payment, interest or collection) with
 * its sale; any plan that already moved money blocks the cancellation.
 */
export async function releaseInstallmentPlanOnSaleCancel(
  trx: Transaction<Database>,
  tenantId: string,
  saleId: number,
): Promise<void> {
  if (!(await hasInstallmentTables(trx))) return;
  const candidates = await activePlans(trx, tenantId, saleId).execute();
  if (!candidates.length) return;
  const planIds = candidates.map((plan) => Number(plan.id));

  const installments = await trx
    .selectFrom('customer_installments')
    .select(['id', 'paid_amount'])
    .where('tenant_id', '=', tenantId)
    .where('plan_id', 'in', planIds)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  const plans = await activePlans(trx, tenantId, saleId).forUpdate().execute();

  const moved =
    plans.some((plan) => Number(plan.down_payment || 0) > 0 || Number(plan.interest_amount || 0) > 0) ||
    installments.some((row) => Number(row.paid_amount || 0) > 0);
  if (moved) {
    throw new AppError(
      'لا يمكن إلغاء فاتورة عليها خطة تقسيط بمقدم أو فائدة أو أقساط محصلة؛ استخدم المرتجع',
      'SALE_CANCEL_HAS_INSTALLMENT_PLAN',
      409,
    );
  }

  await trx
    .updateTable('customer_installments')
    .set({ status: 'cancelled', updated_at: new Date() })
    .where('tenant_id', '=', tenantId)
    .where('plan_id', 'in', planIds)
    .execute();
  await trx
    .updateTable('customer_installment_plans')
    .set({ status: 'cancelled', updated_at: new Date() })
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', planIds)
    .execute();
}

export async function assertSaleHasNoActiveInstallmentPlan(
  trx: Transaction<Database>,
  tenantId: string,
  saleId: number,
): Promise<void> {
  if (!(await hasInstallmentTables(trx))) return;
  if (await activePlans(trx, tenantId, saleId).executeTakeFirst()) {
    throw new AppError(
      'لا يمكن تعديل فاتورة عليها خطة تقسيط نشطة؛ استخدم المرتجع',
      'SALE_EDIT_HAS_INSTALLMENT_PLAN',
      409,
    );
  }
}

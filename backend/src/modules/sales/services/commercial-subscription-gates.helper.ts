import { Kysely, sql } from 'kysely';
import { AppError } from '../../../common/errors/app-error';
import { exceedsCreditLimit } from '../../../common/utils/customer-credit-limit';
import { authorizeManagerSecret } from '../../../common/utils/manager-approval';
import type { MoneyDigits } from '../../../common/utils/money-minor-units.engine';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { Database } from '../../../database/database.types';
import { hasSaleAuthority } from '../helpers/prompt4-sale-gates.helper';
import { formatCreditLimitExceededMessage } from './credit-limit-message';

/** Creating, re-activating or billing a recurring contract needs sale
 * authority or an accepted manager PIN. */
export async function assertSubscriptionApproval(
  db: Kysely<Database>,
  auth: AuthContext,
  managerPin?: string,
): Promise<void> {
  if (hasSaleAuthority(auth, ['canEditInvoices', 'canManageSettings', 'accounting'])) return;
  const pin = String(managerPin || '').trim();
  if (!pin) {
    throw new AppError(
      'عقود الاشتراكات الدورية تحتاج صلاحية محاسبة أو تعديل فواتير أو رقم مدير',
      'SUBSCRIPTION_APPROVAL_REQUIRED',
      403,
    );
  }
  await authorizeManagerSecret(db, auth, pin);
}

/** A contract is refused for a credit-blocked customer, and when one of its
 * invoices alone does not fit in the customer's remaining limit. */
export async function assertSubscriptionCredit(
  db: Kysely<Database>,
  tenantId: string,
  customerId: number,
  recurringAmount: number,
  digits: MoneyDigits,
): Promise<void> {
  // to_jsonb keeps minimal schemas without these columns readable.
  const row = await db
    .selectFrom('customers')
    .select([
      sql<string | null>`to_jsonb(customers)->>'balance'`.as('balance'),
      sql<string | null>`to_jsonb(customers)->>'credit_limit'`.as('credit_limit'),
      sql<string | null>`to_jsonb(customers)->>'credit_unlimited'`.as('credit_unlimited'),
      sql<string | null>`to_jsonb(customers)->>'is_credit_blocked'`.as('is_credit_blocked'),
    ])
    .where('id', '=', customerId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirstOrThrow();

  if (row.is_credit_blocked === 'true') {
    throw new AppError('Customer credit is blocked', 'CUSTOMER_CREDIT_BLOCKED', 400);
  }
  const balance = Number(row.balance || 0);
  const creditLimit = Number(row.credit_limit || 0);
  if (!exceedsCreditLimit(balance + recurringAmount, creditLimit, row.credit_unlimited)) return;
  throw new AppError(
    formatCreditLimitExceededMessage({
      creditLimit,
      currentBalance: balance,
      requestedAmount: recurringAmount,
      digits,
    }),
    'CUSTOMER_CREDIT_LIMIT',
    400,
  );
}

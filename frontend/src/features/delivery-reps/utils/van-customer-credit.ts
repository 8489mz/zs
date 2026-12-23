/**
 * INV-VAN-CUSTOMER-TOTAL-DEBT-VISIBLE: a rep's own share of a
 * customer's debt (balance) is NOT what the credit limit is judged
 * against — the server checks the customer's TOTAL company balance.
 * Every pre-confirmation screen therefore shows both numbers and
 * derives the available credit from the total. creditUnlimited
 * from the server decides the cap; when the flag is absent (old
 * snapshots) the legacy reading applies: limit <= 0 means no cap. A missing total (old offline
 * snapshot) is unconfirmed, never silently treated as the rep share.
 * The server stays the final authority.
 */
export interface VanCustomerCreditFields {
  balance: number;
  totalCompanyBalance?: number | null;
  creditLimit?: number | null;
  creditUnlimited?: boolean | null;
}

export interface VanCustomerCreditView {
  ownShare: number;
  totalDebt: number | null;
  totalKnown: boolean;
  creditLimit: number;
  unlimited: boolean;
  /** null when unlimited or when the total is unconfirmed. */
  availableCredit: number | null;
}

export function vanCustomerCreditView(
  customer: VanCustomerCreditFields,
): VanCustomerCreditView {
  const totalKnown =
    customer.totalCompanyBalance !== undefined &&
    customer.totalCompanyBalance !== null &&
    Number.isFinite(Number(customer.totalCompanyBalance));
  const totalDebt = totalKnown ? Number(customer.totalCompanyBalance) : null;
  const creditLimit = Number(customer.creditLimit || 0);
  const unlimited =
    customer.creditUnlimited === true ||
    (customer.creditUnlimited == null && creditLimit <= 0);
  return {
    ownShare: Number(customer.balance || 0),
    totalDebt,
    totalKnown,
    creditLimit,
    unlimited,
    availableCredit:
      unlimited || totalDebt === null
        ? null
        : Math.max(0, creditLimit - totalDebt),
  };
}

/** True when adding `additionalDebt` would pass the credit ceiling. */
export function vanCustomerWouldExceedCredit(
  customer: VanCustomerCreditFields,
  additionalDebt: number,
): boolean {
  const view = vanCustomerCreditView(customer);
  if (view.unlimited) return false;
  // Unconfirmed total: judge on the rep share as a floor and let the
  // screen show the total as unconfirmed; the server decides finally.
  const base = view.totalDebt ?? view.ownShare;
  return base + Number(additionalDebt || 0) > view.creditLimit + 0.001;
}

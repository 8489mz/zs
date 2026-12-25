/**
 * Cross-rep privacy (owner order 2026-12-25, supersedes the
 * total-debt-visible reading): a rep sees his OWN share of a
 * customer's debt plus the available credit the SERVER derives
 * from the total balance — never the total itself and never
 * another rep's share. The credit ceiling is still judged
 * server-side on the total; availableCredit is the preview.
 * creditUnlimited from the server decides the cap; when the flag
 * is absent (old snapshots) the legacy reading applies: limit
 * <= 0 means no cap. An old offline snapshot may still carry a
 * stored total: it is used ONLY to derive available credit when
 * the server field is absent, and is never displayed. A missing
 * available credit is unconfirmed, never silently the rep share.
 * The server stays the final authority.
 */
export interface VanCustomerCreditFields {
  balance: number;
  /** Server-derived available credit (limit − total, floored). */
  availableCredit?: number | null;
  /** Legacy stored total — derivation input only, never displayed. */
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
  const serverAvailable =
    customer.availableCredit !== undefined &&
    customer.availableCredit !== null &&
    Number.isFinite(Number(customer.availableCredit))
      ? Math.max(0, Number(customer.availableCredit))
      : null;
  return {
    ownShare: Number(customer.balance || 0),
    totalDebt,
    totalKnown,
    creditLimit,
    unlimited,
    availableCredit: unlimited
      ? null
      : (serverAvailable ??
        (totalDebt === null ? null : Math.max(0, creditLimit - totalDebt))),
  };
}

/** True when adding `additionalDebt` would pass the credit ceiling. */
export function vanCustomerWouldExceedCredit(
  customer: VanCustomerCreditFields,
  additionalDebt: number,
): boolean {
  const view = vanCustomerCreditView(customer);
  if (view.unlimited) return false;
  if (view.availableCredit !== null) {
    return Number(additionalDebt || 0) > view.availableCredit + 0.001;
  }
  // Unconfirmed available credit: judge on the rep share as a floor
  // and let the screen show it as unconfirmed; server decides finally.
  return view.ownShare + Number(additionalDebt || 0) > view.creditLimit + 0.001;
}

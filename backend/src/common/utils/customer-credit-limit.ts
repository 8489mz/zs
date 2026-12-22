/**
 * Prompt 6 [P16] — explicit unlimited credit.
 *
 * `credit_limit = 0` no longer means unlimited by itself: unlimited
 * credit requires the explicit `credit_unlimited` flag (migration
 * 0376 backfills pre-existing zero-limit customers to true, so live
 * behaviour is preserved; new customers default to false).
 *
 * Legacy hand-DDL harnesses without the column select the flag via
 * to_jsonb and get null — treated as the OLD behaviour exactly:
 * unlimited only when credit_limit <= 0, capped at a positive limit.
 * A real migrated row always carries true/false.
 */
export function isCreditUnlimited(flag: boolean | string | null | undefined, creditLimit?: number): boolean {
  if (flag == null) return Number(creditLimit || 0) <= 0; // column absent (legacy harness)
  return flag === true || flag === 'true' || flag === 't';
}

/** True when `nextBalance` would pass the customer's credit ceiling. */
export function exceedsCreditLimit(
  nextBalance: number,
  creditLimit: number,
  creditUnlimited: boolean | string | null | undefined,
): boolean {
  if (isCreditUnlimited(creditUnlimited, creditLimit)) return false;
  return nextBalance > Number(creditLimit || 0) + 0.001;
}

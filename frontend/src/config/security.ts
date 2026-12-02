export const MIN_PASSWORD_LENGTH = 4;
export const PASSWORD_MIN_LENGTH_HINT = 'كلمة المرور مطلوبة.';

/** Minimum login-password length for tenant admin accounts. Mirrors the backend policy (INV-PASSWORD-ROLE-MINIMUMS). */
export const ADMIN_MIN_PASSWORD_LENGTH = 6;

/** Minimum login-password length for platform super_admin accounts. */
export const SUPER_ADMIN_MIN_PASSWORD_LENGTH = 12;

/**
 * Role-aware login-password minimum, mirroring the backend
 * passwordMinLengthForRole: super_admin requires 12 characters,
 * admin requires 6 characters, and cashier / other roles require 4.
 */
export function passwordMinLengthForRole(role: unknown): number {
  const normalized = String(role ?? '').trim().toLowerCase();
  if (normalized === 'super_admin') return SUPER_ADMIN_MIN_PASSWORD_LENGTH;
  if (normalized === 'admin') return ADMIN_MIN_PASSWORD_LENGTH;
  return MIN_PASSWORD_LENGTH;
}

/** The hint the profile page shows under the new-password field, with the minimum that actually applies to this role. */
export function passwordMinLengthHint(role: unknown): string {
  return `كلمة المرور الجديدة يجب ألا تقل عن ${passwordMinLengthForRole(role)} أحرف.`;
}

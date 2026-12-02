/*
WHAT THIS PINS (INV-PROFILE-PASSWORD-ROLE-MESSAGES): the profile page
must show the new-password minimum that actually applies to the signed-in
role — 12 for super_admin, 6 for admin, 4 for cashier and everyone else.
*/
import { describe, it, expect } from 'vitest';
import {
  ADMIN_MIN_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  SUPER_ADMIN_MIN_PASSWORD_LENGTH,
  passwordMinLengthForRole,
  passwordMinLengthHint,
} from './security';

describe('profile password minimum hint', () => {
  it('keeps the policy minima (4 cashier/ordinary, 6 admin, 12 super_admin)', () => {
    expect(MIN_PASSWORD_LENGTH).toBe(4);
    expect(ADMIN_MIN_PASSWORD_LENGTH).toBe(6);
    expect(SUPER_ADMIN_MIN_PASSWORD_LENGTH).toBe(12);
  });

  it('requires 12 for super_admin, 6 for admin, 4 for other roles', () => {
    expect(passwordMinLengthForRole('super_admin')).toBe(12);
    expect(passwordMinLengthForRole('admin')).toBe(6);
    expect(passwordMinLengthForRole('cashier')).toBe(4);
    expect(passwordMinLengthForRole('unknown-role')).toBe(4);
    expect(passwordMinLengthForRole(undefined)).toBe(4);
  });

  it('shows 12 for super_admin, 6 for admin, and 4 for cashier', () => {
    expect(passwordMinLengthHint('super_admin')).toBe('كلمة المرور الجديدة يجب ألا تقل عن 12 أحرف.');
    expect(passwordMinLengthHint('admin')).toBe('كلمة المرور الجديدة يجب ألا تقل عن 6 أحرف.');
    expect(passwordMinLengthHint('cashier')).toBe('كلمة المرور الجديدة يجب ألا تقل عن 4 أحرف.');
  });
});

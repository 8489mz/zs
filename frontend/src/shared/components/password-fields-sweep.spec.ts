/*
 * INV-PASSWORD-FIELDS-REAL-PASSWORD-INPUT (2026-12-23): password /
 * PIN / passcode / secret inputs are real password inputs (hidden by
 * default, explicit show/hide toggle where the admin must read what
 * was typed) — never plain text masked only by CSS. This source
 * sweep fails when a new secret input ships as text, and pins both
 * shift-close layouts to type=password.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.resolve(__dirname, '../..');

const SECRET_PATTERN =
  /password|passwd|passcode|managerPin|supervisorPin|\bpin\b|secret|apiKey|api_key|commKey|كلمة المرور|كلمة مرور|رمز اعتماد|رمز المشرف|رمز المدير/i;

/** Documented allowlist: file -> marker that must appear in the tag. */
const ALLOWLIST: Array<{ file: string; marker: string; reason: string }> = [
  {
    file: 'features/auth/pages/ForgotPasswordPage.tsx',
    marker: 'companyCode',
    reason: 'company code lookup field, not a password',
  },
  {
    file: 'features/import-sales/customs-broker-manager/customs-broker-statement-dialog.tsx',
    marker: 'verifyTokenId',
    reason: 'approval request id, not a secret token value',
  },
  {
    file: 'features/maintenance/components/MaintenanceCreateTicketModal.tsx',
    marker: 'formData.passcode',
    reason: "customer device passcode recorded on the maintenance ticket by owner order",
  },
  {
    file: 'features/maintenance/components/PatternLockWidget.tsx',
    marker: 'pattern_lock_widget',
    reason: 'customer device pattern-lock description on the maintenance ticket',
  },
  {
    file: 'shared/components/action-confirm-dialog.tsx',
    marker: 'confirmationValue',
    reason: 'typed confirmation keyword, not a credential',
  },
  {
    file: 'features/hr/components/attendance/BiometricDevicesAndPinsTabs.tsx',
    marker: 'pinDrafts',
    reason: 'admin assigns/views the employee biometric PIN in the grid; not a credential entry',
  },
];

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(tsx|css)$/.test(entry.name) && !entry.name.includes('.spec.') ? [full] : [];
  });
}

describe('password fields are real password inputs', () => {
  it('no CSS-masked plain-text secret field remains', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const source = fs.readFileSync(file, 'utf8');
      const rel = path.relative(SRC, file);
      if (source.includes('secure-password-field')) offenders.push(`${rel}: secure-password-field`);
      for (const match of source.matchAll(/<input\b[\s\S]*?\s\/>/g)) {
        const tag = match[0];
        if (!SECRET_PATTERN.test(tag)) continue;
        if (/type="(checkbox|radio|hidden)"/.test(tag)) continue;
        const type = tag.match(/type=(?:"([^"]*)"|\{([^}]*)\})/);
        const typeValue = type ? (type[1] ?? type[2]) : '';
        if (typeValue.includes('password')) continue;
        if (ALLOWLIST.some((entry) => entry.file === rel && tag.includes(entry.marker))) continue;
        offenders.push(`${rel}: ${tag.replace(/\s+/g, ' ').slice(0, 160)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('both shift-close layouts use type=password with anti-save attrs', () => {
    const source = fs.readFileSync(
      path.join(SRC, 'features/cash-drawer/components/cash-drawer-forms/CashDrawerCloseForm.tsx'),
      'utf8',
    );
    const tags = [...source.matchAll(/<input\b[\s\S]*?\s\/>/g)]
      .map((match) => match[0])
      .filter((tag) => tag.includes("register('managerPin')"));
    expect(tags).toHaveLength(2);
    for (const tag of tags) {
      expect(tag).toContain('type="password"');
      expect(tag).toContain('autoComplete="new-password"');
      expect(tag).toContain('data-lpignore="true"');
      expect(tag).toContain('data-1p-ignore="true"');
      expect(tag).toContain('data-form-type="other"');
    }
  });

  it('no password input accepts browser autofill anywhere (edit forms included)', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const source = fs.readFileSync(file, 'utf8');
      const rel = path.relative(SRC, file);
      for (const match of source.matchAll(/<input\b[\s\S]*?\s\/>/g)) {
        const tag = match[0];
        if (tag.includes('decoy_password_prevent_fill')) continue;
        const type = tag.match(/type=(?:"([^"]*)"|\{([^}]*)\})/);
        const typeValue = type ? (type[1] ?? type[2]) : '';
        if (!typeValue.includes('password')) continue;
        for (const attr of [
          'autoComplete="new-password"',
          'data-lpignore="true"',
          'data-1p-ignore="true"',
          'data-form-type="other"',
        ]) {
          if (!tag.includes(attr)) offenders.push(`${rel}: missing ${attr}: ${tag.replace(/\s+/g, ' ').slice(0, 120)}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('rep edit PIN starts blank and blank means unchanged', () => {
    const source = fs.readFileSync(
      path.join(SRC, 'shared/components/delivery-reps/UpsertDeliveryRepModal.tsx'),
      'utf8',
    );
    expect(source).not.toContain('setPinCodeInput(rep.pin_code');
    expect(source).toContain('pinCode: trimmedPin || undefined');
  });

  it('the shared toggle input hides by default', () => {
    const source = fs.readFileSync(path.join(SRC, 'shared/components/password-toggle-input.tsx'), 'utf8');
    expect(source).toContain('useState(false)');
    expect(source).toContain("show ? 'text' : 'password'");
  });
});

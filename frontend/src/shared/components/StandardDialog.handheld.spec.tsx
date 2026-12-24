import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { StandardDialog } from './StandardDialog';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

describe('StandardDialog handheld viewport & unclipped footer frame (INV-VAN-RECEIPT-CLARITY-AND-HANDHELD-MODALS)', () => {
  it('mounts compact dialogs with standard-dialog-shell-frame flex shell and without forced 560px minHeight', () => {
    render(
      <StandardDialog
        open={true}
        onClose={() => {}}
        title="إتمام الفاتورة"
        compact={true}
        footer={<button type="button">تأكيد</button>}
      >
        <div>محتوى النافذة</div>
      </StandardDialog>,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('standard-dialog-shell-frame');
    expect(dialog.className).toContain('dialog-compact');
    const container = dialog.querySelector('.standard-dialog-container') as HTMLElement | null;
    expect(container).toBeTruthy();
    expect(container?.style.minHeight).toBe('auto');
    expect(screen.getByRole('button', { name: 'تأكيد' })).toBeTruthy();
  });

  it('locks header/footer and caps max-height with 100dvh !important on <= 640px handhelds so bottom buttons never clip', () => {
    const cssPath = resolve(process.cwd(), 'src/styles/partials/global-dialog-shell.css');
    const css = readFileSync(cssPath, 'utf8');

    // 1. Pinned flex-column frame for all StandardDialog shells.
    expect(css).toContain('.dialog-shell.standard-dialog-shell-frame');
    expect(css).toMatch(/\.dialog-shell\.standard-dialog-shell-frame\s*\{[\s\S]*?display:\s*flex\s*!important;[\s\S]*?overflow:\s*hidden\s*!important;/);
    expect(css).toMatch(/\.dialog-shell\.standard-dialog-shell-frame\s+\.standard-dialog-body\s*\{[\s\S]*?min-height:\s*0\s*!important;[\s\S]*?overflow-y:\s*auto\s*!important;/);

    // 2. <= 640px handheld media query beats max-height: 820px and does NOT apply the old 48px top gap.
    const mobileBlockMatch = css.match(/@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?\n\}/);
    expect(mobileBlockMatch).toBeTruthy();
    const mobileBlock = mobileBlockMatch![0];
    expect(mobileBlock).not.toContain('48px');
    expect(mobileBlock).toContain('100dvh');
    expect(mobileBlock).toMatch(/max-height:\s*calc\(100dvh[\s\S]*?!important/);
    expect(mobileBlock).toContain('align-items: center !important');
  });
});

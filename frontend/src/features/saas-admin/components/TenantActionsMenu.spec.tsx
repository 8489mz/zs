import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SaasTenantRow } from '@/features/saas-admin/api/saas-admin.api';
import { TenantActionsMenu } from './TenantActionsMenu';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

describe('TenantActionsMenu action hub trigger', () => {
  it('is icon-only with tooltip and accessible name, and still opens the hub', () => {
    const onOpenActionHub = vi.fn();
    const row = { id: 'tenant-1', slug: 'tenant-1', businessName: 'Tenant One' } as SaasTenantRow;

    render(
      <TenantActionsMenu
        row={row}
        platformTenantId="zs"
        onImpersonate={vi.fn()}
        isImpersonating={false}
        onShowDetails={vi.fn()}
        onShowSubscriptions={vi.fn()}
        onShareWelcome={vi.fn()}
        onRenew={vi.fn()}
        onOpenActionHub={onOpenActionHub}
      />,
    );

    const button = screen.getByRole('button', { name: 'إجراءات المشترك' });
    expect(button.getAttribute('title')).toBe('إجراءات المشترك');
    expect(button.textContent?.trim()).toBe('');
    expect(button.querySelector('svg')).not.toBeNull();

    fireEvent.click(button);
    expect(onOpenActionHub).toHaveBeenCalledWith(row);
  });
});

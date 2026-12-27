import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth-store';
import { commercialSubscriptionsApi } from '../api/commercial-subscriptions.api';
import { SubscriptionsListPage } from '../pages/SubscriptionsListPage';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key, i18n: { language: 'ar' } }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

const contract = { id: 'sub_1', contract_number: 'SUB-1', status: 'paused', billing_period: 'monthly', next_billing_date: '2026-01-01' };

function signIn(role: string, permissions: string[]) {
  useAuthStore.setState({ user: { id: '1', username: 'u', role, permissions } } as never);
}

describe('recurring contract approval on screen', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(commercialSubscriptionsApi, 'list').mockResolvedValue([contract] as never);
    vi.spyOn(commercialSubscriptionsApi, 'updateStatus').mockResolvedValue({ success: true });
  });

  it('asks a user without authority for the manager PIN before resuming', async () => {
    signIn('cashier', ['sales']);
    render(<SubscriptionsListPage />);
    fireEvent.click(await screen.findByText('استئناف'));
    expect(commercialSubscriptionsApi.updateStatus).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText('أدخل رمز المدير أو كلمة المرور'), { target: { value: '1234' } });
    fireEvent.click(screen.getByText('اعتماد وتنفيذ'));
    await waitFor(() =>
      expect(commercialSubscriptionsApi.updateStatus).toHaveBeenCalledWith('sub_1', 'active', '1234'),
    );
  });

  it('resumes directly for an admin', async () => {
    signIn('admin', ['sales']);
    render(<SubscriptionsListPage />);
    fireEvent.click(await screen.findByText('استئناف'));
    await waitFor(() =>
      expect(commercialSubscriptionsApi.updateStatus).toHaveBeenCalledWith('sub_1', 'active', undefined),
    );
    expect(screen.queryByPlaceholderText('أدخل رمز المدير أو كلمة المرور')).toBeNull();
  });
});

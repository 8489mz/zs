import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createTestQueryClient } from '@/test/test-query-client';
import { VanDiscountOtpDialog } from './VanDiscountOtpDialog';
import { AdminHeader } from './admin-header';
import { MemoryRouter } from 'react-router-dom';

const { mockListOtps, mockGenerateOtp, mockRevokeOtp } = vi.hoisted(() => ({
  mockListOtps: vi.fn(),
  mockGenerateOtp: vi.fn(),
  mockRevokeOtp: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('../../api/van-sales.api', () => ({
  vanSalesApi: {
    listDiscountApprovalOtps: mockListOtps,
    generateDiscountApprovalOtp: mockGenerateOtp,
    revokeDiscountApprovalOtp: mockRevokeOtp,
  },
}));

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

describe('VanDiscountOtpDialog & AdminHeader OTP trigger', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListOtps.mockResolvedValue({
      ok: true,
      items: [
        {
          id: 11,
          codeHint: '42',
          scope: 'van_discount',
          repId: 47,
          repName: 'محمود',
          reason: 'خصم جملة',
          createdByUserId: 1,
          createdByName: 'عماد فخري',
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          consumedAt: null,
          consumedSaleId: null,
          consumedDocNo: null,
          consumedRepId: null,
          consumedRepName: null,
          revokedAt: null,
          createdAt: new Date().toISOString(),
          status: 'active',
        },
        {
          id: 10,
          codeHint: '88',
          scope: 'van_discount',
          repId: null,
          repName: null,
          reason: null,
          createdByUserId: 1,
          createdByName: 'عماد فخري',
          expiresAt: new Date().toISOString(),
          consumedAt: new Date().toISOString(),
          consumedSaleId: 501,
          consumedDocNo: 'VAN-261230-0011',
          consumedRepId: 47,
          consumedRepName: 'محمود',
          revokedAt: null,
          createdAt: new Date().toISOString(),
          status: 'consumed',
        },
      ],
    });
    mockGenerateOtp.mockResolvedValue({
      ok: true,
      otp: {
        id: 12,
        code: '482915',
        codeHint: '15',
        repId: null,
        repName: null,
        reason: null,
        ttlMinutes: 15,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        createdByName: 'عماد فخري',
      },
    });
    mockRevokeOtp.mockResolvedValue({ ok: true, revoked: true, alreadyRevoked: false });
  });

  it('AdminHeader renders the OTP trigger button and fires callback on click', () => {
    const onOpenOtp = vi.fn();
    render(
      <MemoryRouter>
        <AdminHeader activeTab="trips" setIsSettingsModalOpen={vi.fn()} onOpenDiscountOtpModal={onOpenOtp} />
      </MemoryRouter>,
    );
    const btn = screen.getByText('كود خصم (OTP)');
    fireEvent.click(btn);
    expect(onOpenOtp).toHaveBeenCalledTimes(1);
  });

  it('generates a 6-digit one-time code, renders active/consumed history, and revokes active codes', async () => {
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <VanDiscountOtpDialog open onClose={vi.fn()} reps={[{ id: 47, name: 'محمود' }]} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText('••••42')).toBeTruthy();
    expect(screen.getByText(/VAN-261230-0011/)).toBeTruthy();

    fireEvent.click(screen.getByText('توليد كود لمرة واحدة (6 أرقام)'));
    await waitFor(() => expect(mockGenerateOtp).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('482 915')).toBeTruthy();

    fireEvent.click(screen.getByText('إلغاء'));
    await waitFor(() => expect(mockRevokeOtp).toHaveBeenCalledWith(11));
  });
});

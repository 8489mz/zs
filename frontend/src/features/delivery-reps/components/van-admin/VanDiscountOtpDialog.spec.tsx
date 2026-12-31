import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createTestQueryClient } from '@/test/test-query-client';
import { VanDiscountOtpDialog } from './VanDiscountOtpDialog';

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

describe('VanDiscountOtpDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListOtps.mockResolvedValue({
      ok: true,
      total: 2,
      hasMore: false,
      activeCount: 1,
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
          saleDetails: null,
        },
        {
          id: 10,
          codeHint: '88',
          scope: 'van_discount',
          repId: null,
          repName: null,
          reason: 'خصم عميل جملة',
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
          saleDetails: {
            saleId: 501,
            docNo: 'VAN-261230-0011',
            customerId: 77,
            customerName: 'ماركت النيل',
            paymentType: 'cash',
            createdAt: new Date().toISOString(),
            subtotal: 1000,
            totalDiscount: 120,
            systemCashDiscount: 0,
            repDiscount: 120,
            discountPercent: 12,
            repDiscountPercent: 12,
            priceCutAmount: 0,
            total: 880,
            discountScope: 'line',
            hasBelowCostItem: true,
            itemsCount: 2,
            items: [
              {
                productName: 'زيت عباد الشمس 1 لتر',
                qty: 5,
                unitName: 'زجاجة',
                unitPrice: 100,
                lineGross: 500,
                lineDiscount: 80,
                allocatedDiscount: 0,
                totalDiscount: 80,
                discountPercent: 16,
                netLineTotal: 420,
                costLineTotal: 430,
                belowCost: true,
                isBonus: false,
              },
              {
                productName: 'سكر أبيض 1 كجم',
                qty: 10,
                unitName: 'كيس',
                unitPrice: 50,
                lineGross: 500,
                lineDiscount: 40,
                allocatedDiscount: 0,
                totalDiscount: 40,
                discountPercent: 8,
                netLineTotal: 460,
                costLineTotal: 400,
                belowCost: false,
                isBonus: false,
              },
            ],
          },
        },
        {
          id: 9,
          codeHint: '64',
          scope: 'van_discount',
          repId: 47,
          repName: 'محمود',
          reason: null,
          createdByUserId: 1,
          createdByName: 'عماد فخري',
          expiresAt: new Date().toISOString(),
          consumedAt: new Date().toISOString(),
          consumedSaleId: 500,
          consumedDocNo: 'VAN-261230-0005',
          consumedRepId: 47,
          consumedRepName: 'محمود',
          revokedAt: null,
          createdAt: new Date().toISOString(),
          status: 'consumed',
          saleDetails: {
            saleId: 500,
            docNo: 'VAN-261230-0005',
            customerId: 78,
            customerName: 'سوبر ماركت الهدى',
            paymentType: 'credit',
            createdAt: new Date().toISOString(),
            subtotal: 300,
            totalDiscount: 30,
            systemCashDiscount: 0,
            repDiscount: 30,
            discountPercent: 10,
            repDiscountPercent: 10,
            priceCutAmount: 0,
            total: 270,
            discountScope: 'invoice',
            hasBelowCostItem: false,
            itemsCount: 1,
            items: [],
          },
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

  it('generates OTP, keeps details collapsed by default, expands item breakdown on click, and revokes active codes', async () => {
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <VanDiscountOtpDialog open onClose={vi.fn()} reps={[{ id: 47, name: 'محمود' }]} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText('••••42')).toBeTruthy();
    expect(screen.getByText(/VAN-261230-0011/)).toBeTruthy();
    expect(screen.getByText(/ماركت النيل/)).toBeTruthy();
    expect(screen.queryByTestId('otp-details-panel-10')).toBeNull();

    // Expand consumed OTP details inline (non-shrinking card + single-open accordion)
    expect(screen.getByTestId('otp-history-row-10').style.flexShrink).toBe('0');
    fireEvent.click(screen.getByTestId('otp-details-toggle-10'));
    expect(await screen.findByTestId('otp-details-panel-10')).toBeTruthy();
    expect(screen.getByText('زيت عباد الشمس 1 لتر')).toBeTruthy();
    expect(screen.getByText('سكر أبيض 1 كجم')).toBeTruthy();
    expect(screen.getByText(/16%/)).toBeTruthy();

    // Expanding another OTP row automatically collapses the previously opened row
    fireEvent.click(screen.getByTestId('otp-details-toggle-9'));
    expect(await screen.findByTestId('otp-details-panel-9')).toBeTruthy();
    expect(screen.queryByTestId('otp-details-panel-10')).toBeNull();

    // Manual refresh button triggers refetch
    fireEvent.click(screen.getByTestId('otp-history-refresh-btn'));
    await waitFor(() => expect(mockListOtps.mock.calls.length).toBeGreaterThanOrEqual(2));

    // Generate & revoke
    fireEvent.click(screen.getByText('توليد كود لمرة واحدة (6 أرقام)'));
    await waitFor(() => expect(mockGenerateOtp).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('482 915')).toBeTruthy();

    fireEvent.click(screen.getByText('إلغاء'));
    await waitFor(() => expect(mockRevokeOtp).toHaveBeenCalledWith(11));
  });

  it('flips the generated OTP card to a green consumed confirmation when live refresh sees consumption', async () => {
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <VanDiscountOtpDialog open onClose={vi.fn()} reps={[{ id: 47, name: 'محمود' }]} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText('••••42')).toBeTruthy();
    fireEvent.click(screen.getByText('توليد كود لمرة واحدة (6 أرقام)'));
    expect(await screen.findByTestId('generated-discount-otp-box')).toBeTruthy();

    mockListOtps.mockResolvedValueOnce({
      ok: true,
      total: 1,
      hasMore: false,
      activeCount: 0,
      items: [
        {
          id: 12,
          codeHint: '15',
          scope: 'van_discount',
          repId: 47,
          repName: 'محمود',
          reason: null,
          createdByUserId: 1,
          createdByName: 'عماد فخري',
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          consumedAt: new Date().toISOString(),
          consumedSaleId: 599,
          consumedDocNo: 'VAN-261231-0001',
          consumedRepId: 47,
          consumedRepName: 'محمود',
          revokedAt: null,
          createdAt: new Date().toISOString(),
          status: 'consumed',
          saleDetails: {
            saleId: 599,
            docNo: 'VAN-261231-0001',
            customerId: 77,
            customerName: 'ماركت الموجي',
            paymentType: 'cash',
            createdAt: new Date().toISOString(),
            subtotal: 500,
            totalDiscount: 50,
            systemCashDiscount: 0,
            repDiscount: 50,
            discountPercent: 10,
            repDiscountPercent: 10,
            priceCutAmount: 0,
            total: 450,
            discountScope: 'invoice',
            hasBelowCostItem: false,
            itemsCount: 1,
            items: [],
          },
        },
      ],
    });

    fireEvent.click(screen.getByTestId('otp-history-refresh-btn'));
    const consumedCard = await screen.findByTestId('generated-discount-otp-consumed');
    expect(within(consumedCard).getByText(/تم استخدام الكود بنجاح/)).toBeTruthy();
    expect(within(consumedCard).getByText(/ماركت الموجي/)).toBeTruthy();
  });
});

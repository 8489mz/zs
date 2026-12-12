import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as runtimeEnv from '@/shared/system/runtime-environment';
import { ownerAlertsApi, type OwnerAlertsOverviewResponse } from '../api/owner-alerts.api';
import { OwnerAlertsSection } from '../components/workspace-sections/owner-alerts/OwnerAlertsSection';

vi.mock('@/shared/system/runtime-environment', () => ({
  isDesktopOfflineApp: vi.fn(() => false),
}));

vi.mock('../api/owner-alerts.api', () => ({
  ownerAlertsApi: {
    getOverview: vi.fn(),
    updateSettings: vi.fn(),
    updateRecipientPrefs: vi.fn(),
    updateRecipientRole: vi.fn(),
    createLinkToken: vi.fn(),
    revokeRecipient: vi.fn(),
    sendTestAlert: vi.fn(),
    previewSilentPreset: vi.fn(),
    applySilentPreset: vi.fn(),
    revertSilentPreset: vi.fn(),
  },
}));

const MOCK_OVERVIEW: OwnerAlertsOverviewResponse = {
  ok: true,
  botConfigured: true,
  botUsername: 'ZSystemsOwnerBot',
  currencyCode: 'EGP',
  currencySymbol: 'ج.م',
  timeZone: 'Africa/Cairo',
  activeRecipientsCount: 1,
  settings: {
    enabled: true,
    silentMonitoringPresetActive: false,
    previousGatesSnapshot: null,
    alertOnSaleCancel: true,
    alertOnSaleEdit: true,
    alertOnReturn: true,
    returnAlertThreshold: 200,
    alertOnManualDiscount: true,
    manualDiscountAlertPct: 10,
    alertOnBelowCost: true,
    alertOnNegativeStock: true,
    negativeStockAlertCost: 0,
    alertOnShiftShortage: true,
    shiftShortageAlertThreshold: 10,
    alertOnShiftCloseDigest: true,
    shiftDigestVarianceOnly: false,
    alertOnVelocity: true,
    velocityMaxCancelsPerShift: 3,
    velocityMaxReturnsPerShift: 3,
    velocityMaxDiscountsPerShift: 5,
    velocityMaxPriceEditsPerShift: 3,
    dailyDigestEnabled: false,
    dailyDigestTime: '23:30',
    morningBriefEnabled: false,
    morningBriefTime: '09:30',
    weeklyPulseEnabled: false,
    weeklyPulseDay: 5,
    weeklyPulseTime: '22:00',
    lateShiftOpenEnabled: false,
    expectedOpenTime: '09:00',
    lateOpenGraceMinutes: 15,
    workingDays: [0, 1, 2, 3, 4, 5, 6],
    workHoursEnd: '23:59',
    zeroSaleGapEnabled: false,
    zeroSaleGapMinutes: 150,
    stockReplenishAlertEnabled: false,
    stockPurchaseAlertEnabled: false,
    stockImminentAlertEnabled: false,
    stockZeroFastAlertEnabled: false,
    stockAlertTimeAm: '10:00',
    stockAlertTimePm: '15:00',
    stockImminentDaysThreshold: 5,
    stockTargetCoverDays: 4,
  },
  posBlockingGates: {
    posMaxDiscountThresholdEnabled: true,
    posMaxDiscountThresholdType: 'percentage',
    posMaxDiscountThresholdValue: 40,
    posLargeCashRefundThreshold: 2000,
  },
  recipients: [
    {
      id: 1,
      label: 'هاتف المالك',
      status: 'active',
      recipientRole: 'owner',
      telegramChatIdMasked: '•••1234',
      telegramUsername: 'owner_test',
      telegramFirstName: 'أحمد',
      linkedAt: '2026-12-11T10:00:00.000Z',
      revokedAt: null,
      lastError: null,
      notificationPrefs: null,
      createdAt: '2026-12-11T10:00:00.000Z',
    },
  ],
  recentDeliveries: [],
};

function renderSection() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <OwnerAlertsSection />
    </QueryClientProvider>,
  );
}

describe('OwnerAlertsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(runtimeEnv.isDesktopOfflineApp).mockReturnValue(false);
    vi.mocked(ownerAlertsApi.getOverview).mockResolvedValue(MOCK_OVERVIEW);
    vi.mocked(ownerAlertsApi.updateSettings).mockResolvedValue({
      ok: true,
      settings: MOCK_OVERVIEW.settings,
      tamperAlertQueued: false,
    });
    vi.mocked(ownerAlertsApi.updateRecipientRole).mockResolvedValue({
      ok: true,
      recipientId: 1,
      recipientRole: 'warehouse_keeper',
      tamperAlertQueued: true,
    });
    vi.mocked(ownerAlertsApi.updateRecipientPrefs).mockResolvedValue({
      ok: true,
      recipientId: 1,
      notificationPrefs: { daily_digest: true },
      tamperAlertQueued: false,
    });
  });

  it('shows Cloud SaaS locked upgrade card in Electron/Desktop with zero API calls', () => {
    vi.mocked(runtimeEnv.isDesktopOfflineApp).mockReturnValue(true);
    renderSection();
    expect(screen.getByText(/ميزة سحابية حصرية/)).toBeInTheDocument();
    expect(ownerAlertsApi.getOverview).not.toHaveBeenCalled();
  });

  it('renders Cloud SaaS overview with linked Telegram recipient, schedule card, and preset control', async () => {
    renderSection();
    expect(await screen.findByText('رادار المالك وكشف التلاعب اللحظي عبر تليجرام')).toBeInTheDocument();
    expect(screen.getByText('هاتف المالك')).toBeInTheDocument();
    expect(screen.getByText('التحكم في الإشعارات والتقارير المجدولة وتنبيهات التشغيل الذكية')).toBeInTheDocument();
    const presetBtn = screen.getByRole('button', { name: /تفعيل وضع المراقبة الصامتة/ });
    expect(presetBtn).not.toBeDisabled();
  });

  it('disables Silent Monitoring Preset button when no active Telegram recipient is linked', async () => {
    vi.mocked(ownerAlertsApi.getOverview).mockResolvedValue({
      ...MOCK_OVERVIEW,
      activeRecipientsCount: 0,
      recipients: [],
    });
    renderSection();
    const presetBtn = await screen.findByRole('button', { name: /تفعيل وضع المراقبة الصامتة/ });
    expect(presetBtn).toBeDisabled();
  });

  it('saves Phase 2 scheduled reports and smart operational alerts settings', async () => {
    renderSection();
    await screen.findByText('التحكم في الإشعارات والتقارير المجدولة وتنبيهات التشغيل الذكية');

    const dailyCheckbox = screen.getByRole('checkbox', { name: /الملخص التنفيذي اليومي/ });
    fireEvent.click(dailyCheckbox);
    const saveBtn = screen.getByRole('button', { name: 'حفظ إعدادات الجدولة' });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(ownerAlertsApi.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          dailyDigestEnabled: true,
          dailyDigestTime: '23:30',
          zeroSaleGapMinutes: 150,
        }),
      );
    });
  });

  it('opens per-recipient notification preferences modal with locked security_tamper notice and saves', async () => {
    renderSection();
    await screen.findByText('هاتف المالك');

    fireEvent.click(screen.getByRole('button', { name: /تفضيلات/ }));
    expect(await screen.findByText(/تفضيلات الإشعارات — هاتف المالك/)).toBeInTheDocument();
    expect(screen.getByText(/تنبيه التخريب الصامت مقفول أمنياً ولا يمكن تعطيله أبداً/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'حفظ التفضيلات' }));
    await waitFor(() => {
      expect(ownerAlertsApi.updateRecipientPrefs).toHaveBeenCalledWith(1, expect.objectContaining({ sale_cancelled: true }));
    });
  });

  it('saves smart stock radar toggles and updates recipient role cleanly', async () => {
    renderSection();
    await screen.findByText('رادار المخزون والإمداد الذكي (المحل مقابل المخازن والمشتريات)');

    const replenishCheckbox = screen.getByRole('checkbox', {
      name: /التزويد الداخلي \(تحويل من المخازن للمحل/,
    });
    fireEvent.click(replenishCheckbox);
    fireEvent.click(screen.getByRole('button', { name: 'حفظ إعدادات المخزون الذكي' }));

    await waitFor(() => {
      expect(ownerAlertsApi.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          stockReplenishAlertEnabled: true,
          stockAlertTimeAm: '10:00',
          stockAlertTimePm: '15:00',
          stockTargetCoverDays: 4,
          stockImminentDaysThreshold: 5,
        }),
      );
    });

    const roleSelect = screen.getByLabelText('دور المستلم هاتف المالك');
    fireEvent.change(roleSelect, { target: { value: 'warehouse_keeper' } });
    await waitFor(() => {
      expect(ownerAlertsApi.updateRecipientRole).toHaveBeenCalledWith(1, 'warehouse_keeper');
    });
  });
});

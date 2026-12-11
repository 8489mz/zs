import { render, screen } from '@testing-library/react';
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
    alertOnVelocity: true,
    velocityMaxCancelsPerShift: 3,
    velocityMaxReturnsPerShift: 3,
    velocityMaxDiscountsPerShift: 5,
    velocityMaxPriceEditsPerShift: 3,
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
      telegramChatIdMasked: '•••1234',
      telegramUsername: 'owner_test',
      telegramFirstName: 'أحمد',
      linkedAt: '2026-12-11T10:00:00.000Z',
      revokedAt: null,
      lastError: null,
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
  });

  it('shows Cloud SaaS locked upgrade card in Electron/Desktop with zero API calls', () => {
    vi.mocked(runtimeEnv.isDesktopOfflineApp).mockReturnValue(true);
    renderSection();
    expect(screen.getByText(/ميزة سحابية حصرية/)).toBeInTheDocument();
    expect(ownerAlertsApi.getOverview).not.toHaveBeenCalled();
  });

  it('renders Cloud SaaS overview with linked Telegram recipient and preset control', async () => {
    renderSection();
    expect(await screen.findByText('رادار المالك وكشف التلاعب اللحظي عبر تليجرام')).toBeInTheDocument();
    expect(screen.getByText('هاتف المالك')).toBeInTheDocument();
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
});

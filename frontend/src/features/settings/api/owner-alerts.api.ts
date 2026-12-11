import { http } from '@/lib/http';

export interface OwnerAlertSettingsDto {
  enabled: boolean;
  silentMonitoringPresetActive: boolean;
  previousGatesSnapshot: Record<string, unknown> | null;
  alertOnSaleCancel: boolean;
  alertOnReturn: boolean;
  returnAlertThreshold: number;
  alertOnManualDiscount: boolean;
  manualDiscountAlertPct: number;
  alertOnBelowCost: boolean;
  alertOnNegativeStock: boolean;
  negativeStockAlertCost: number;
  alertOnShiftShortage: boolean;
  shiftShortageAlertThreshold: number;
  alertOnShiftCloseDigest: boolean;
  alertOnVelocity: boolean;
  velocityMaxCancelsPerShift: number;
  velocityMaxReturnsPerShift: number;
  velocityMaxDiscountsPerShift: number;
  velocityMaxPriceEditsPerShift: number;
}

export interface PosBlockingGatesDto {
  posMaxDiscountThresholdEnabled: boolean;
  posMaxDiscountThresholdType: 'percentage' | 'fixed';
  posMaxDiscountThresholdValue: number;
  posLargeCashRefundThreshold: number;
}

export interface OwnerAlertRecipientDto {
  id: number;
  label: string;
  status: 'active' | 'blocked_by_user' | 'revoked' | string;
  telegramChatIdMasked: string | null;
  telegramUsername: string | null;
  telegramFirstName: string | null;
  linkedAt: string | null;
  revokedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface OwnerAlertDeliveryDto {
  id: number;
  eventType: string;
  severity: string;
  status: string;
  attempts: number;
  lastError: string | null;
  sentAt: string | null;
  createdAt: string;
}

export interface OwnerAlertsOverviewResponse {
  ok: boolean;
  botConfigured: boolean;
  botUsername: string;
  currencyCode: string;
  currencySymbol: string;
  timeZone: string;
  settings: OwnerAlertSettingsDto;
  posBlockingGates: PosBlockingGatesDto;
  activeRecipientsCount: number;
  recipients: OwnerAlertRecipientDto[];
  recentDeliveries: OwnerAlertDeliveryDto[];
}

export interface OwnerAlertLinkTokenResponse {
  ok: boolean;
  recipientId: number;
  label: string;
  deepLinkUrl: string;
  expiresAt: string;
  ttlSeconds: number;
}

export interface SilentPresetPreviewResponse {
  ok: boolean;
  canApply: boolean;
  activeRecipientsCount: number;
  presetActive: boolean;
  canRevert: boolean;
  activeCashiersCount: number;
  current: {
    discountHardCapEnabled: boolean;
    discountHardCapType: 'percentage' | 'fixed';
    discountHardCapValue: number;
    cashRefundHardCap: number;
    manualDiscountAlertPct: number;
    returnAlertThreshold: number;
  };
  recommended: {
    discountHardCapPct: number;
    cashRefundHardCap: number;
    manualDiscountAlertPct: number;
    returnAlertThreshold: number;
    safeCashierPerms: string[];
    lockedProtections: string[];
  };
}

export const ownerAlertsApi = {
  getOverview: () => http<OwnerAlertsOverviewResponse>('/api/owner-alerts'),

  updateSettings: (payload: Partial<OwnerAlertSettingsDto>) =>
    http<{ ok: boolean; settings: OwnerAlertSettingsDto; tamperAlertQueued: boolean }>('/api/owner-alerts/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  createLinkToken: (label: string) =>
    http<OwnerAlertLinkTokenResponse>('/api/owner-alerts/link-token', {
      method: 'POST',
      body: JSON.stringify({ label }),
    }),

  revokeRecipient: (id: number) =>
    http<{ ok: boolean; revokedId: number }>(`/api/owner-alerts/recipients/${id}`, {
      method: 'DELETE',
    }),

  sendTestAlert: (note?: string) =>
    http<{ ok: boolean; queuedCount: number }>('/api/owner-alerts/test', {
      method: 'POST',
      body: JSON.stringify({ note }),
    }),

  previewSilentPreset: () => http<SilentPresetPreviewResponse>('/api/owner-alerts/preset/silent-monitoring'),

  applySilentPreset: (payload: {
    discountHardCapPct: number;
    cashRefundHardCap: number;
    manualDiscountAlertPct: number;
    returnAlertThreshold: number;
    grantSafeCashierOperationalPerms: boolean;
  }) =>
    http<{ ok: boolean; presetActive: boolean; updatedCashiersCount: number }>(
      '/api/owner-alerts/preset/silent-monitoring/apply',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  revertSilentPreset: () =>
    http<{ ok: boolean; presetActive: boolean }>('/api/owner-alerts/preset/silent-monitoring/revert', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
};

import { describe, expect, it } from 'vitest';
import type { AntiTheftSettingsSnapshot } from '../api/cashier-fraud-radar.api';
import { changedAntiTheftSettings, rebaseAntiTheftDraft } from './anti-theft-settings';

const opened: AntiTheftSettingsSnapshot = {
  requirePinForNoSale: false,
  enforceMandatoryReceiptPrint: false,
  lockWeightedManualEdit: false,
  requireElectronicPaymentRef: false,
  strictTwoStepTransfers: false,
  requireManagerForWriteOff: false,
  enforceBlindStockCount: false,
  enforceBlindPurchaseReceiving: false,
  blockOverdueDeliveryRep: false,
  cartClearAlertThreshold: 200,
  writeOffAlertThreshold: 500,
  inTransitAlertHours: 4,
  deliveryOverdueHours: 20,
  defaultDeliveryCustodyCap: 0,
};

describe('anti-theft settings save', () => {
  it('sends only the edited keys', () => {
    expect(changedAntiTheftSettings(opened, { ...opened, writeOffAlertThreshold: 900 })).toEqual({
      antiTheftWriteOffAlertThreshold: 900,
    });
    expect(changedAntiTheftSettings(opened, opened)).toEqual({});
  });

  it('keeps an edit across a refresh and takes the other fresh values', () => {
    const draft = { ...opened, requirePinForNoSale: true };
    const fresh = { ...opened, writeOffAlertThreshold: 900 };
    const rebased = rebaseAntiTheftDraft(opened, draft, fresh);
    expect(rebased).toEqual({ ...fresh, requirePinForNoSale: true });
    expect(changedAntiTheftSettings(fresh, rebased)).toEqual({ antiTheftRequirePinForNoSale: true });
  });
});

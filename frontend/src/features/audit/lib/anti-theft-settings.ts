import type { AntiTheftSettingsSnapshot } from '../api/cashier-fraud-radar.api';

type Snapshot = AntiTheftSettingsSnapshot;

export function toAntiTheftPayload(next: Snapshot): Record<string, boolean | number> {
  return {
    antiTheftRequirePinForNoSale: next.requirePinForNoSale,
    antiTheftEnforceMandatoryReceiptPrint: next.enforceMandatoryReceiptPrint,
    antiTheftLockWeightedManualEdit: next.lockWeightedManualEdit,
    antiTheftRequireElectronicPaymentRef: next.requireElectronicPaymentRef,
    antiTheftStrictTwoStepTransfers: next.strictTwoStepTransfers,
    antiTheftRequireManagerForWriteOff: next.requireManagerForWriteOff,
    antiTheftEnforceBlindStockCount: next.enforceBlindStockCount,
    antiTheftEnforceBlindPurchaseReceiving: next.enforceBlindPurchaseReceiving,
    antiTheftBlockOverdueDeliveryRep: next.blockOverdueDeliveryRep,
    antiTheftCartClearAlertThreshold: Math.max(0, Number(next.cartClearAlertThreshold || 0)),
    antiTheftWriteOffAlertThreshold: Math.max(0, Number(next.writeOffAlertThreshold || 0)),
    antiTheftInTransitAlertHours: Math.max(1, Number(next.inTransitAlertHours || 4)),
    antiTheftDeliveryOverdueHours: Math.max(1, Number(next.deliveryOverdueHours || 20)),
    antiTheftDefaultDeliveryCustodyCap: Math.max(0, Number(next.defaultDeliveryCustodyCap || 0)),
  };
}

/** Only the keys that differ from the settings the draft was opened with. */
export function changedAntiTheftSettings(opened: Snapshot, next: Snapshot): Record<string, boolean | number> {
  const before = toAntiTheftPayload(opened);
  return Object.fromEntries(Object.entries(toAntiTheftPayload(next)).filter(([key, value]) => before[key] !== value));
}

/** Refreshed server values reach the fields the user has not edited. */
export function rebaseAntiTheftDraft(opened: Snapshot, draft: Snapshot, fresh: Snapshot): Snapshot {
  const edited = Object.entries(draft).filter(([key, value]) => value !== opened[key as keyof Snapshot]);
  return { ...fresh, ...Object.fromEntries(edited) };
}

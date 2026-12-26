import { dropUnchangedVanSettings } from '@/features/settings';

export interface VanSettingsDrafts {
  blindCount: boolean;
  blindCash: boolean;
  showTargets: boolean;
  discountCap: number;
  preSales: boolean;
  bogo: boolean;
  autoCommission: boolean;
}

/** The values the van settings dialog shows for the stored settings. */
export function vanSettingsDrafts(stored: Record<string, any>): VanSettingsDrafts {
  const cap = Number(stored.vanRepDiscountCapPercent);
  return {
    blindCount: stored.vanBlindCountMode ?? stored.vanSettlementBlindMode ?? true,
    blindCash: stored.vanBlindCashMode ?? stored.vanSettlementBlindMode ?? true,
    showTargets: stored.vanShowRepTargets ?? true,
    discountCap: Number.isFinite(cap) ? cap : 5,
    preSales: stored.vanPreSalesEnabled === true,
    bogo: stored.vanBogoEnabled === true,
    autoCommission: stored.vanAutoCommissionEnabled === true,
  };
}

function toSettings(drafts: VanSettingsDrafts): Record<string, unknown> {
  return {
    vanBlindCountMode: drafts.blindCount,
    vanBlindCashMode: drafts.blindCash,
    vanShowRepTargets: drafts.showTargets,
    vanSettlementBlindMode: drafts.blindCash,
    vanRepDiscountCapPercent: drafts.discountCap,
    vanPreSalesEnabled: drafts.preSales,
    vanBogoEnabled: drafts.bogo,
    vanAutoCommissionEnabled: drafts.autoCommission,
  };
}

/** Only what the manager changed in the dialog; empty when nothing did. */
export function changedVanSettings(stored: Record<string, any>, drafts: VanSettingsDrafts) {
  return dropUnchangedVanSettings(toSettings(drafts), toSettings(vanSettingsDrafts(stored)));
}

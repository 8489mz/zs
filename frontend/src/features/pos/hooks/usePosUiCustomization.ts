import { useRef, useState, useEffect, useCallback } from 'react';
import { useSettingsQuery } from '@/shared/hooks/use-catalog-queries';
import { settingsApi } from '@/shared/api/settings.api';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from '@/shared/components/system-alert';

export interface PosUiCustomization {
  showSearchBar: boolean;
  showPriceTierToggle: boolean;
  defaultPriceType: 'retail' | 'wholesale';
  showCategories: boolean;
  showQuickFilters: boolean;
  mobileGridColumns: '2' | '3' | 'auto';
  autoHideBottomNav: boolean;
  cardLayout: 'comfortable' | 'compact' | 'gallery';
  mobileCardLayout: 'comfortable' | 'compact' | 'gallery';
  checkoutMode: 'auto' | 'express' | 'detailed';
  defaultPaymentChannel: 'auto' | 'cash' | 'card' | 'wallet';
  hideOutOfStockItems: boolean;
}

export const POS_UI_CUSTOMIZATION_KEY = 'pos_ui_customization_v1';
export const POS_UI_CUSTOMIZATION_EVENT = 'pos-ui-customization-changed';

export const DEFAULT_POS_UI_CUSTOMIZATION: PosUiCustomization = {
  showSearchBar: true,
  showPriceTierToggle: true,
  defaultPriceType: 'retail',
  showCategories: true,
  showQuickFilters: true,
  mobileGridColumns: 'auto',
  autoHideBottomNav: true,
  cardLayout: 'comfortable',
  mobileCardLayout: 'compact',
  checkoutMode: 'auto',
  defaultPaymentChannel: 'auto',
  hideOutOfStockItems: false,
};

function readLocalCustomization(): Partial<PosUiCustomization> | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(POS_UI_CUSTOMIZATION_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function resolvePosUiCustomization(settings?: Record<string, any> | null): PosUiCustomization {
  const local = readLocalCustomization();

  const showSearchBar = local?.showSearchBar !== undefined
    ? Boolean(local.showSearchBar)
    : settings?.posShowSearchBar !== false;

  const showPriceTierToggle = local?.showPriceTierToggle !== undefined
    ? Boolean(local.showPriceTierToggle)
    : settings?.posShowPriceTierToggle !== false;

  const defaultPriceType: 'retail' | 'wholesale' = local?.defaultPriceType !== undefined
    ? (local.defaultPriceType === 'wholesale' ? 'wholesale' : 'retail')
    : (settings?.posDefaultPriceType === 'wholesale' ? 'wholesale' : 'retail');

  const showCategories = local?.showCategories !== undefined
    ? Boolean(local.showCategories)
    : settings?.posShowCategories !== false;

  const showQuickFilters = local?.showQuickFilters !== undefined
    ? Boolean(local.showQuickFilters)
    : settings?.posShowQuickFilters !== false;

  const mobileGridColumns: '2' | '3' | 'auto' = local?.mobileGridColumns !== undefined
    ? local.mobileGridColumns
    : (settings?.posMobileGridColumns === '3' ? '3' : settings?.posMobileGridColumns === '2' ? '2' : 'auto');

  const autoHideBottomNav = local?.autoHideBottomNav !== undefined
    ? Boolean(local.autoHideBottomNav)
    : settings?.posAutoHideBottomNav !== false;

  const cardLayout: 'comfortable' | 'compact' | 'gallery' = local?.cardLayout !== undefined
    ? local.cardLayout
    : (settings?.posProductCardLayout || 'comfortable');

  const mobileCardLayout: 'comfortable' | 'compact' | 'gallery' = local?.mobileCardLayout !== undefined
    ? local.mobileCardLayout
    : (settings?.posMobileCardLayout || 'compact');

  const checkoutMode: 'auto' | 'express' | 'detailed' = local?.checkoutMode !== undefined
    ? local.checkoutMode
    : (settings?.posCheckoutMode || 'auto');

  const defaultPaymentChannel: 'auto' | 'cash' | 'card' | 'wallet' = local?.defaultPaymentChannel !== undefined
    ? local.defaultPaymentChannel
    : (settings?.posDefaultPaymentChannel || 'auto');

  const hideOutOfStockItems = local?.hideOutOfStockItems !== undefined
    ? Boolean(local.hideOutOfStockItems)
    : settings?.posHideOutOfStockItems === true;

  return {
    showSearchBar,
    showPriceTierToggle,
    defaultPriceType,
    showCategories,
    showQuickFilters,
    mobileGridColumns,
    autoHideBottomNav,
    cardLayout,
    mobileCardLayout,
    checkoutMode,
    defaultPaymentChannel,
    hideOutOfStockItems,
  };
}

export function usePosUiCustomization() {
  const queryClient = useQueryClient();
  const settingsQuery = useSettingsQuery();
  const [customization, setCustomizationState] = useState<PosUiCustomization>(() =>
    resolvePosUiCustomization(settingsQuery.data)
  );

  useEffect(() => {
    setCustomizationState(resolvePosUiCustomization(settingsQuery.data));
  }, [settingsQuery.data]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleCustomizationChange = (e: Event) => {
      const detail = (e as CustomEvent<PosUiCustomization>).detail;
      if (detail) {
        setCustomizationState(detail);
      } else {
        setCustomizationState(resolvePosUiCustomization(settingsQuery.data));
      }
    };

    window.addEventListener(POS_UI_CUSTOMIZATION_EVENT, handleCustomizationChange);
    return () => {
      window.removeEventListener(POS_UI_CUSTOMIZATION_EVENT, handleCustomizationChange);
    };
  }, [settingsQuery.data]);

  // Choices kept on this device whose save to the tenant failed: they no
  // longer look edited, so the next save has to carry them explicitly.
  const unsavedKeysRef = useRef(new Set<string>());

  const saveCustomization = useCallback(
    async (patch: Partial<PosUiCustomization>, persistToTenant = true) => {
      const next: PosUiCustomization = {
        ...customization,
        ...patch,
      };

      setCustomizationState(next);

      if (typeof window !== 'undefined') {
        try {
          const currentLocal = readLocalCustomization() || {};
          window.localStorage.setItem(
            POS_UI_CUSTOMIZATION_KEY,
            JSON.stringify({ ...currentLocal, ...patch })
          );
          if (patch.cardLayout) {
            window.localStorage.setItem('pos-card-density-desktop-v1', patch.cardLayout);
          }
          if (patch.mobileCardLayout) {
            window.localStorage.setItem('pos-card-density-mobile-v1', patch.mobileCardLayout);
          }
          window.dispatchEvent(
            new CustomEvent(POS_UI_CUSTOMIZATION_EVENT, { detail: next })
          );
        } catch {}
      }

      if (persistToTenant) {
        try {
          // Only what the user actually changed reaches the shared settings.
          const changed: Partial<PosUiCustomization> = Object.fromEntries(
            Object.entries(patch).filter(
              ([key, value]) => unsavedKeysRef.current.has(key) || value !== customization[key as keyof PosUiCustomization],
            ),
          );
          Object.keys(changed).forEach((key) => unsavedKeysRef.current.add(key));
          const payload: Record<string, any> = {};
          if (changed.showSearchBar !== undefined) payload.posShowSearchBar = changed.showSearchBar;
          if (changed.showPriceTierToggle !== undefined) payload.posShowPriceTierToggle = changed.showPriceTierToggle;
          if (changed.defaultPriceType !== undefined) payload.posDefaultPriceType = changed.defaultPriceType;
          if (changed.showCategories !== undefined) payload.posShowCategories = changed.showCategories;
          if (changed.showQuickFilters !== undefined) payload.posShowQuickFilters = changed.showQuickFilters;
          if (changed.mobileGridColumns !== undefined) payload.posMobileGridColumns = changed.mobileGridColumns;
          if (changed.autoHideBottomNav !== undefined) payload.posAutoHideBottomNav = changed.autoHideBottomNav;
          if (changed.cardLayout !== undefined) payload.posProductCardLayout = changed.cardLayout;
          if (changed.mobileCardLayout !== undefined) payload.posMobileCardLayout = changed.mobileCardLayout;
          if (changed.checkoutMode !== undefined) payload.posCheckoutMode = changed.checkoutMode;
          if (changed.defaultPaymentChannel !== undefined) payload.posDefaultPaymentChannel = changed.defaultPaymentChannel;
          if (changed.hideOutOfStockItems !== undefined) payload.posHideOutOfStockItems = changed.hideOutOfStockItems;

          if (Object.keys(payload).length > 0) {
            await settingsApi.update(payload);
            Object.keys(changed).forEach((key) => unsavedKeysRef.current.delete(key));
            void queryClient.invalidateQueries({ queryKey: ['settings'] });
          }
        } catch {
          // Local storage fallback ensures the device keeps the user's choice;
          // the caller words its message from this result.
          return false;
        }
      }
      return true;
    },
    [customization, queryClient]
  );

  const resetCustomization = useCallback(async () => {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(POS_UI_CUSTOMIZATION_KEY);
        window.localStorage.removeItem('pos-card-density-preference-v2');
        window.localStorage.removeItem('pos-card-density-preference-v1');
        window.localStorage.removeItem('pos-card-density-desktop-v1');
        window.localStorage.removeItem('pos-card-density-mobile-v1');
        window.dispatchEvent(
          new CustomEvent(POS_UI_CUSTOMIZATION_EVENT, { detail: DEFAULT_POS_UI_CUSTOMIZATION })
        );
      } catch {}
    }
    setCustomizationState(DEFAULT_POS_UI_CUSTOMIZATION);
    toast.success('تمت استعادة الإعدادات الافتراضية لواجهة الكاشير');
  }, []);

  return {
    customization,
    saveCustomization,
    resetCustomization,
  };
}

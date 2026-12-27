/*
 * WHAT THIS PINS: the blind-settlement, rep-discount-cap and
 * cash-discount cards used to sit inside the POS-settings block of
 * the sales/inventory rules section. A wholesale/van tenant has POS
 * forced off, so its owner could never see or edit them, while
 * retail/restaurant/pharmacy tenants saw the van-only blind/cap
 * cards wrongly. The cards now live in their own van settings
 * section: all three cards render only for van tenants (van or
 * delivery-reps module, or a wholesale/distribution activity — the
 * same signals as the van printing box), cash discount included
 * (owner visibility matrix; its POS application logic is unchanged,
 * only the settings card is van-only).
 *
 * WHAT IS DRIVEN (real tab, mocked i18n + POS bridge + router):
 * render the sales/inventory tab with a real react-hook-form form.
 * - wholesale_van with POS off -> all three cards.
 * - retail / restaurant / pharmacy with POS on and no van -> all
 *   three absent.
 * - retail with the van module on -> all three cards.
 * - retail with POS off and no van -> none of the three.
 * - retail with POS off and delivery reps on -> all three cards.
 *
 * NOT DRIVEN: saving the values (payload round-trip is pinned in
 * contracts.spec.ts); the van-admin dialog copies of blind/cap.
 */
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { describe, expect, it, vi } from 'vitest';
import { SalesInventorySettingsTab } from './SalesInventorySettingsTab';
import type { SettingsFormInput, SettingsFormOutput } from '@/features/settings/schemas/settings.schema';

window.HTMLElement.prototype.scrollIntoView = vi.fn() as unknown as typeof window.HTMLElement.prototype.scrollIntoView;

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

vi.mock('@/features/pos', () => ({
  posApi: {
    testTerminalConnection: vi.fn().mockResolvedValue({ success: false }),
  },
  HardwareBridgeClient: {
    isAvailable: vi.fn().mockResolvedValue(false),
    testTerminal: vi.fn().mockResolvedValue({ success: false }),
  },
}));

const BLIND_LABEL = 'حجب كمية الجرد';
const CAP_LABEL = 'سقف خصم المناديب %';
const CASH_LABEL = 'خصم الدفع النقدي %';

function renderTab(options: {
  businessIndustry: string;
  posModuleEnabled: boolean;
  vanSalesModuleEnabled?: boolean;
  deliveryRepsModuleEnabled?: boolean;
  allVerticalModulesOn?: boolean;
}) {
  const {
    businessIndustry,
    posModuleEnabled,
    vanSalesModuleEnabled = false,
    deliveryRepsModuleEnabled = false,
    allVerticalModulesOn = false,
  } = options;
  const TestHost = () => {
    const form = useForm<SettingsFormInput, undefined, SettingsFormOutput>({
      defaultValues: {
        businessIndustry,
        posModuleEnabled,
        vanSalesModuleEnabled,
        deliveryRepsModuleEnabled,
        restaurantModuleEnabled: businessIndustry === 'restaurant',
        contractingModuleEnabled: allVerticalModulesOn,
        maritimeFreightModuleEnabled: allVerticalModulesOn,
        manufacturingModuleEnabled: allVerticalModulesOn,
        weightedBarcodeEnabled: false,
        vanSettlementBlindMode: false,
        vanRepDiscountCapPercent: 5,
        cashDiscountPercent: 0,
        loyaltyPointsPer100Egp: 10,
        loyaltyPointRedeemValue: 0.1,
      },
    });
    return (
      <MemoryRouter>
        <SalesInventorySettingsTab
          form={form}
          disabled={false}
          activeTab="sales_inventory"
          settings={
            {
              storeName: 'Shop',
              businessIndustry,
              posModuleEnabled,
              vanSalesModuleEnabled,
              deliveryRepsModuleEnabled,
            }
          }
        />
      </MemoryRouter>
    );
  };
  return render(<TestHost />);
}

function expectCards(blind: boolean, cap: boolean, cash: boolean) {
  expect(screen.queryByText(BLIND_LABEL) !== null).toBe(blind);
  expect(screen.queryByText(CAP_LABEL) !== null).toBe(cap);
  expect(screen.queryByText(CASH_LABEL) !== null).toBe(cash);
  expect(document.getElementById('vanBlindCountMode') !== null).toBe(blind);
  expect(document.getElementById('vanBlindCashMode') !== null).toBe(blind);
  expect(document.getElementById('vanShowRepTargets') !== null).toBe(blind);
  expect(document.getElementById('vanRepDiscountCapPercent') !== null).toBe(cap);
  expect(document.getElementById('cashDiscountPercent') !== null).toBe(cash);
}

describe('SalesInventorySettingsTab van settings cards', () => {
  it('shows blind, cap and cash cards to a wholesale_van tenant with POS off', () => {
    renderTab({ businessIndustry: 'wholesale_van', posModuleEnabled: false });
    expectCards(true, true, true);
  });

  it('hides all three cards from a retail tenant without van', () => {
    renderTab({ businessIndustry: 'retail_general', posModuleEnabled: true });
    expectCards(false, false, false);
  });

  it('hides all three cards from a restaurant tenant without van', () => {
    renderTab({ businessIndustry: 'restaurant', posModuleEnabled: true });
    expectCards(false, false, false);
  });

  it('hides all three cards from a pharmacy tenant without van', () => {
    renderTab({ businessIndustry: 'pharmacy', posModuleEnabled: true });
    expectCards(false, false, false);
  });

  it('shows all three cards to a retail tenant with the van module on', () => {
    renderTab({
      businessIndustry: 'retail_general',
      posModuleEnabled: true,
      vanSalesModuleEnabled: true,
    });
    expectCards(true, true, true);
  });

  it('shows all three cards with POS off when delivery reps are on', () => {
    renderTab({
      businessIndustry: 'retail_general',
      posModuleEnabled: false,
      deliveryRepsModuleEnabled: true,
    });
    expectCards(true, true, true);
  });

  it('shows none of the three cards with POS off and no van signals', () => {
    renderTab({ businessIndustry: 'retail_general', posModuleEnabled: false });
    expectCards(false, false, false);
  });
  it('hides contracting/maritime/manufacturing sections from a van tenant with every module on', () => {
    renderTab({ businessIndustry: 'wholesale_van', posModuleEnabled: false, allVerticalModulesOn: true });
    expect(screen.queryByText(/BOQ & IPC Controls/)).toBeNull();
    expect(screen.queryByText(/Maritime Operations/)).toBeNull();
    expect(screen.queryByText(/ضوابط التصنيع والإنتاج/)).toBeNull();
    expectCards(true, true, true);
  });

  it('shows contracting its own section and hides maritime/manufacturing', () => {
    renderTab({ businessIndustry: 'contracting', posModuleEnabled: false, allVerticalModulesOn: true });
    expect(screen.queryByText(/BOQ & IPC Controls/)).not.toBeNull();
    expect(screen.queryByText(/Maritime Operations/)).toBeNull();
    expect(screen.queryByText(/ضوابط التصنيع والإنتاج/)).toBeNull();
  });
});

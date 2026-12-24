/**
 * Render-level pins for the wrong-boxes batch: each box renders for
 * its own activity and stays out of the others, driven through the
 * real components (settings/tenant supplied, i18n falls back to the
 * Arabic literals).
 */
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { useForm } from "react-hook-form";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "@/stores/auth-store";
import { StorefrontSettingsHeader } from "@/features/storefront/components/storefront-settings/StorefrontSettingsHeader";
import { PosSaleSuccessDialog } from "@/shared/components/PosSaleSuccessDialog";
import { FashionVariantsBuilder } from "@/features/products/components/FashionVariantsBuilder";
import { PricingScopeFormulaSection } from "@/features/pricing-center/components/PricingScopeFormulaSection";
import { DisplaysPortalPage } from "@/features/pos/pages/DisplaysPortalPage";
import { SalesInventorySettingsTab } from "@/features/settings/components/forms/tabs/SalesInventorySettingsTab";
import { ModulesSettingsOwnerActivity } from "@/features/settings/components/forms/tabs/modules-settings/modules-settings-owner-activity";
import type {
  SettingsFormInput,
  SettingsFormOutput,
} from "@/features/settings/schemas/settings.schema";
import type { AppSettings, Sale } from "@/types/domain";
import type { AuthTenant, AuthUser } from "@/types/auth";

const hoisted = vi.hoisted(() => ({
  settings: undefined as Partial<AppSettings> | undefined,
}));

function makeUser(
  overrides: Partial<AuthUser> & Pick<AuthUser, "id" | "role" | "permissions">,
): AuthUser {
  return {
    username: "user",
    displayName: "User",
    branchIds: [],
    defaultBranchId: "",
    ...overrides,
  };
}

function makeTenant(
  overrides: Partial<AuthTenant> & Pick<AuthTenant, "id">,
): AuthTenant {
  return {
    accountId: "a-1",
    slug: "shop",
    businessName: "Shop",
    status: "active",
    isTrial: false,
    trialEndsAt: null,
    trialDaysRemaining: null,
    ...overrides,
  };
}

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: "ar" },
  }),
}));

vi.mock("@/shared/hooks/use-catalog-queries", () => ({
  useSettingsQuery: () => ({ data: hoisted.settings }),
}));

vi.mock("@/stores/toolbar-store", () => ({
  useAppToolbar: () => {},
}));

vi.mock("@/shared/lib/hardware-bridge-client", () => ({
  HardwareBridgeClient: {
    isAvailable: vi.fn().mockResolvedValue(false),
    kickDrawer: vi.fn().mockResolvedValue({ ok: true }),
  },
}));

vi.mock("@/features/pos", () => ({
  posApi: {
    testTerminalConnection: vi.fn().mockResolvedValue({ success: false }),
  },
  HardwareBridgeClient: {
    isAvailable: vi.fn().mockResolvedValue(false),
    testTerminal: vi.fn().mockResolvedValue({ success: false }),
  },
}));

window.HTMLElement.prototype.scrollIntoView =
  vi.fn() as unknown as typeof window.HTMLElement.prototype.scrollIntoView;

beforeEach(() => {
  hoisted.settings = undefined;
  useAuthStore.setState({ user: null, tenant: null });
});

describe("wrong boxes: storefront table QR", () => {
  const headerProps = {
    storeUrl: "https://example.test/shop",
    storeSlug: "shop",
    copySuccess: false,
    pendingOrders: 0,
    activeTab: "settings" as const,
    setActiveTab: vi.fn(),
    savedSuccess: false,
    onCopy: vi.fn(),
    onOpenQr: vi.fn(),
    onGoToOrders: vi.fn(),
  };

  it("retail storefront hides the table QR button, restaurant keeps it", () => {
    const { rerender } = render(
      <MemoryRouter>
        <StorefrontSettingsHeader
          {...headerProps}
          restaurantModuleEnabled={false}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByText("طباعة QR للطاولات")).toBeNull();
    rerender(
      <MemoryRouter>
        <StorefrontSettingsHeader {...headerProps} restaurantModuleEnabled />
      </MemoryRouter>,
    );
    expect(screen.queryByText("طباعة QR للطاولات")).not.toBeNull();
  });
});

describe("wrong boxes: kitchen button in the sale success dialog", () => {
  const sale = {
    id: "sale-1",
    docNo: "S-100",
    paymentType: "cash",
    total: 120,
    paidAmount: 120,
    items: [],
    payments: [],
  } as unknown as Sale;
  const dialogProps = {
    open: true,
    sale,
    onClose: vi.fn(),
    onNewSale: vi.fn(),
    onPrintReceipt: vi.fn(),
    onPrintA4: vi.fn(),
    onPrintKitchen: vi.fn(),
  };

  it("retail with a kitchen printer configured still hides the kitchen button", () => {
    render(
      <MemoryRouter>
        <PosSaleSuccessDialog
          {...dialogProps}
          settings={
            {
              storeName: "Shop",
              activityType: "retail_general",
              posKitchenPrinterEnabled: true,
            }
          }
        />
      </MemoryRouter>,
    );
    expect(screen.queryByText("طباعة للمطبخ")).toBeNull();
  });

  it("restaurant keeps the kitchen button", () => {
    render(
      <MemoryRouter>
        <PosSaleSuccessDialog
          {...dialogProps}
          settings={
            {
              storeName: "Shop",
              activityType: "restaurant",
              restaurantModuleEnabled: true,
              posKitchenPrinterEnabled: true,
            }
          }
        />
      </MemoryRouter>,
    );
    expect(screen.queryByText("طباعة للمطبخ")).not.toBeNull();
  });
});

describe("wrong boxes: variant builder tabs", () => {
  const builderProps = {
    mode: "standard" as const,
    name: "Item",
    styleCode: "",
    colorsValue: "",
    sizesValue: "",
    defaultStock: 0,
    barcodePrefix: "",
    rows: [],
    onColorsChange: vi.fn(),
    onSizesChange: vi.fn(),
    onDefaultStockChange: vi.fn(),
    onBarcodePrefixChange: vi.fn(),
    onRowsChange: vi.fn(),
  };

  it("clothes shop: fashion + custom, no scents tab", () => {
    hoisted.settings = {
      activityType: "clothing",
      clothingModuleEnabled: true,
    };
    render(<FashionVariantsBuilder {...builderProps} />);
    expect(screen.queryByText("ملابس وأحذية")).not.toBeNull();
    expect(screen.queryByText("مخصص")).not.toBeNull();
    expect(screen.queryByText("روائح ونكهات")).toBeNull();
    expect(screen.queryByText("أحجام وعبوات")).toBeNull();
  });

  it("attar shop: scents + sizes + custom, no fashion tab", () => {
    hoisted.settings = { activityType: "spices" };
    render(<FashionVariantsBuilder {...builderProps} />);
    expect(screen.queryByText("روائح ونكهات")).not.toBeNull();
    expect(screen.queryByText("أحجام وعبوات")).not.toBeNull();
    expect(screen.queryByText("مخصص")).not.toBeNull();
    expect(screen.queryByText("ملابس وأحذية")).toBeNull();
  });

  it("generic retail: sizes + custom only", () => {
    hoisted.settings = { activityType: "retail_general" };
    render(<FashionVariantsBuilder {...builderProps} />);
    expect(screen.queryByText("أحجام وعبوات")).not.toBeNull();
    expect(screen.queryByText("مخصص")).not.toBeNull();
    expect(screen.queryByText("روائح ونكهات")).toBeNull();
    expect(screen.queryByText("ملابس وأحذية")).toBeNull();
  });
});

describe("wrong boxes: pricing centre clothing filter", () => {
  const payload = {
    filters: {},
    operation: { type: "percent", value: 0 },
    rounding: { mode: "none", ending: "", nearestStep: 0 },
    targets: [],
  };

  it("market hides the clothing item-kind filter, clothes keeps it", () => {
    hoisted.settings = { activityType: "supermarket" };
    const { rerender } = render(
      <PricingScopeFormulaSection
        payload={payload}
        setPayload={vi.fn()}
        suppliers={[]}
        categories={[]}
      />,
    );
    expect(screen.queryByText("نوع الصنف")).toBeNull();
    hoisted.settings = {
      activityType: "clothing",
      clothingModuleEnabled: true,
    };
    rerender(
      <PricingScopeFormulaSection
        payload={payload}
        setPayload={vi.fn()}
        suppliers={[]}
        categories={[]}
      />,
    );
    expect(screen.queryByText("نوع الصنف")).not.toBeNull();
  });
});

describe("wrong boxes: displays portal open to retail", () => {
  it("retail tenant sees signage + customer display, no restaurant tiles", () => {
    hoisted.settings = {
      activityType: "retail_general",
      posModuleEnabled: true,
    };
    useAuthStore.setState({
      user: makeUser({ id: "u1", role: "admin", permissions: ["sales"] }),
      tenant: makeTenant({
        id: "t1",
        activityType: "retail_general",
        features: ["sales", "pos", "catalog"],
      }),
    });
    render(
      <MemoryRouter>
        <DisplaysPortalPage />
      </MemoryRouter>,
    );
    expect(screen.queryByText(/Digital Signage/)).not.toBeNull();
    expect(screen.queryByText(/Customer Facing Display/)).not.toBeNull();
    expect(screen.queryByText(/Kitchen Display/)).toBeNull();
    expect(screen.queryByText(/Pickup Board/)).toBeNull();
    expect(screen.queryByText(/Captain Station/)).toBeNull();
  });

  it("restaurant tenant keeps every tile", () => {
    hoisted.settings = {
      activityType: "restaurant",
      restaurantModuleEnabled: true,
      posModuleEnabled: true,
    };
    useAuthStore.setState({
      user: makeUser({ id: "u1", role: "admin", permissions: ["sales"] }),
      tenant: makeTenant({
        id: "t1",
        activityType: "restaurant",
        features: ["sales", "pos", "restaurant"],
      }),
    });
    render(
      <MemoryRouter>
        <DisplaysPortalPage />
      </MemoryRouter>,
    );
    expect(screen.queryByText(/Kitchen Display/)).not.toBeNull();
    expect(screen.queryByText(/Digital Signage/)).not.toBeNull();
  });
});

describe("wrong boxes: anti-theft box", () => {
  function renderTab(
    businessIndustry: string,
    posModuleEnabled: boolean,
    extra: Partial<SettingsFormInput> = {},
  ) {
    const TestHost = () => {
      const form = useForm<SettingsFormInput, undefined, SettingsFormOutput>({
        defaultValues: {
          businessIndustry,
          posModuleEnabled,
          vanSalesModuleEnabled: false,
          deliveryRepsModuleEnabled: false,
          restaurantModuleEnabled: false,
          contractingModuleEnabled: businessIndustry === "contracting",
          maritimeFreightModuleEnabled: false,
          manufacturingModuleEnabled: businessIndustry === "manufacturing",
          weightedBarcodeEnabled: false,
          loyaltyPointsPer100Egp: 10,
          loyaltyPointRedeemValue: 0.1,
          ...extra,
        },
      });
      return (
        <MemoryRouter>
          <SalesInventorySettingsTab
            form={form}
            disabled={false}
            activeTab="sales_inventory"
            settings={{
              storeName: "Shop",
              businessIndustry,
              posModuleEnabled,
              vanSalesModuleEnabled: extra.vanSalesModuleEnabled,
              deliveryRepsModuleEnabled: extra.deliveryRepsModuleEnabled,
              restaurantModuleEnabled: extra.restaurantModuleEnabled,
              contractingModuleEnabled: extra.contractingModuleEnabled,
              maritimeFreightModuleEnabled: extra.maritimeFreightModuleEnabled,
              manufacturingModuleEnabled: extra.manufacturingModuleEnabled,
              weightedBarcodeEnabled: extra.weightedBarcodeEnabled,
            }}
          />
        </MemoryRouter>
      );
    };
    return render(<TestHost />);
  }

  const LABEL = /Loss Prevention Shield/;

  it("manufacturing and contracting hide the anti-theft box", () => {
    const { unmount } = renderTab("manufacturing", false);
    expect(screen.queryByText(LABEL)).toBeNull();
    unmount();
    renderTab("contracting", false);
    expect(screen.queryByText(LABEL)).toBeNull();
  });

  it("retail POS and van (POS off) keep the anti-theft box", () => {
    const { unmount } = renderTab("retail_general", true);
    expect(screen.queryByText(LABEL)).not.toBeNull();
    unmount();
    renderTab("wholesale_van", false, { vanSalesModuleEnabled: true });
    expect(screen.queryByText(LABEL)).not.toBeNull();
  });
});

describe("wrong boxes: owner activity settings section", () => {
  function renderOwner(
    activityType: string,
    values: Partial<SettingsFormInput> = {},
  ) {
    const TestHost = () => {
      const form = useForm<SettingsFormInput, undefined, SettingsFormOutput>({
        defaultValues: {
          businessIndustry: activityType,
          posModuleEnabled: true,
          weightedBarcodeEnabled: false,
          technicianCommissionRate: 30,
          defaultProductKind: "standard" as const,
          ...values,
        },
      });
      return (
        <ModulesSettingsOwnerActivity
          form={form}
          disabled={false}
          activityType={activityType}
        />
      );
    };
    return render(<TestHost />);
  }

  it("market owner gets the weighted toggle only", () => {
    renderOwner("supermarket");
    expect(screen.queryByText(/باركود الميزان/)).not.toBeNull();
    expect(screen.queryByText(/عمولة فني/)).toBeNull();
    expect(screen.queryByText(/النمط الافتراضي/)).toBeNull();
  });

  it("maintenance owner gets the commission rate", () => {
    renderOwner("maintenance", { enableMobileStoreFeatures: true });
    expect(screen.queryByText(/عمولة فني/)).not.toBeNull();
  });

  it("clothing owner gets the default product kind", () => {
    renderOwner("clothing", { clothingModuleEnabled: true });
    expect(screen.queryByText(/النمط الافتراضي/)).not.toBeNull();
  });

  it("contracting owner gets no owner activity section", () => {
    renderOwner("contracting", { posModuleEnabled: false });
    expect(screen.queryByText(/إعدادات نشاطك/)).toBeNull();
  });
});

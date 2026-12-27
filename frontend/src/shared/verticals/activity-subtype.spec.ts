import { describe, expect, it } from "vitest";
import {
  defaultVariantTemplate,
  isModuleCardVisibleForActivity,
  isSettingsVerticalVisible,
  resolveActivitySubtype,
  showClothingPricingFilter,
  showDeliveryRepsTab,
  showFoodPlatformChannels,
  variantTemplatesFor,
  weightedBarcodeDefaultOn,
} from "./activity-subtype";

const s = (activityType: string, extra: Record<string, unknown> = {}) => ({
  activityType,
  ...extra,
});

describe("activity subtype signal", () => {
  it("reads the subtype the vertical collapses away", () => {
    expect(resolveActivitySubtype(s("clothing"))).toBe("clothing");
    expect(resolveActivitySubtype(s("supermarket"))).toBe("supermarket");
    expect(resolveActivitySubtype(s("spices"))).toBe("spices");
    expect(resolveActivitySubtype(s("perfumes"))).toBe("perfumes");
    expect(resolveActivitySubtype({ businessIndustry: "clothing" })).toBe(
      "clothing",
    );
    expect(resolveActivitySubtype(undefined, { activityType: "spices" })).toBe(
      "spices",
    );
    // A generic spelling never masks a specific recorded activity.
    expect(
      resolveActivitySubtype(
        { activityType: "retail_general" },
        { activityType: "clothing" },
      ),
    ).toBe("clothing");
    expect(resolveActivitySubtype(s("retail_general"))).toBe("retail_general");
    expect(resolveActivitySubtype({})).toBe("unknown");
    expect(resolveActivitySubtype(s("something-else"))).toBe("unknown");
  });

  it("food-platform channels: restaurant/market/attar/pharmacy only", () => {
    for (const activity of [
      "restaurant",
      "supermarket",
      "spices",
      "pharmacy",
    ]) {
      expect(showFoodPlatformChannels(s(activity)), activity).toBe(true);
    }
    for (const activity of [
      "clothing",
      "maintenance",
      "wholesale_van",
      "warehousing",
      "manufacturing",
      "contracting",
      "maritime_freight",
      "retail_general",
    ]) {
      expect(showFoodPlatformChannels(s(activity)), activity).toBe(false);
    }
    expect(showFoodPlatformChannels({})).toBe(false);
    expect(
      showFoodPlatformChannels(
        s("retail_general", { restaurantModuleEnabled: true }),
      ),
    ).toBe(true);
    expect(
      showFoodPlatformChannels(
        s("retail_general", { enablePharmacyModule: true }),
      ),
    ).toBe(true);
  });

  it("weighted-barcode prospective default: market/attar/restaurant on, the rest off", () => {
    for (const activity of ["supermarket", "spices", "restaurant"]) {
      expect(weightedBarcodeDefaultOn(s(activity)), activity).toBe(true);
    }
    for (const activity of [
      "clothing",
      "maintenance",
      "pharmacy",
      "wholesale_van",
      "warehousing",
      "manufacturing",
      "contracting",
      "maritime_freight",
      "retail_general",
      "perfumes",
    ]) {
      expect(weightedBarcodeDefaultOn(s(activity)), activity).toBe(false);
    }
    expect(weightedBarcodeDefaultOn({})).toBe(false);
  });

  it("clothing pricing filter: clothes subtype or variants enabled only", () => {
    expect(showClothingPricingFilter(s("clothing"))).toBe(true);
    expect(
      showClothingPricingFilter(
        s("retail_general", { clothingModuleEnabled: true }),
      ),
    ).toBe(true);
    expect(showClothingPricingFilter(s("supermarket"))).toBe(false);
    expect(showClothingPricingFilter(s("spices"))).toBe(false);
    expect(showClothingPricingFilter({})).toBe(false);
  });

  it("variant tabs are activity-appropriate plus custom", () => {
    expect(variantTemplatesFor(s("clothing"))).toEqual(["fashion", "custom"]);
    expect(variantTemplatesFor(s("spices"))).toEqual([
      "scents",
      "sizes",
      "custom",
    ]);
    expect(variantTemplatesFor(s("perfumes"))).toEqual([
      "scents",
      "sizes",
      "custom",
    ]);
    expect(variantTemplatesFor(s("supermarket"))).toEqual(["sizes", "custom"]);
    expect(variantTemplatesFor(s("retail_general"))).toEqual([
      "sizes",
      "custom",
    ]);
    expect(variantTemplatesFor({})).toEqual(["sizes", "custom"]);
    expect(variantTemplatesFor(s("restaurant"))).toEqual(["custom"]);
    expect(defaultVariantTemplate(s("clothing"))).toBe("fashion");
    expect(defaultVariantTemplate(s("perfumes"))).toBe("scents");
    expect(defaultVariantTemplate(s("spices"))).toBe("scents");
  });

  it("delivery-reps tab: commerce visible, manufacturing/contracting/maritime/warehousing hidden", () => {
    for (const activity of [
      "retail_general",
      "supermarket",
      "spices",
      "clothing",
      "restaurant",
      "pharmacy",
      "maintenance",
      "wholesale_van",
    ]) {
      expect(showDeliveryRepsTab(s(activity)), activity).toBe(true);
    }
    for (const activity of [
      "manufacturing",
      "contracting",
      "maritime_freight",
      "warehousing",
    ]) {
      expect(showDeliveryRepsTab(s(activity)), activity).toBe(false);
    }
    expect(showDeliveryRepsTab({})).toBe(true);
  });

  it("module cards: other-activity cards hidden, general add-ons stay", () => {
    const van = s("wholesale_van");
    expect(
      isModuleCardVisibleForActivity("enablePharmacyModule", van, {
        features: [],
      }),
    ).toBe(false);
    expect(
      isModuleCardVisibleForActivity("manufacturingModuleEnabled", van, {
        features: [],
      }),
    ).toBe(false);
    expect(
      isModuleCardVisibleForActivity("restaurantModuleEnabled", van, {
        features: [],
      }),
    ).toBe(false);
    expect(
      isModuleCardVisibleForActivity("clothingModuleEnabled", van, {
        features: [],
      }),
    ).toBe(false);
    expect(
      isModuleCardVisibleForActivity("enableMobileStoreFeatures", van, {
        features: [],
      }),
    ).toBe(false);
    expect(
      isModuleCardVisibleForActivity("weightedBarcodeEnabled", van, {
        features: [],
      }),
    ).toBe(false);
    expect(
      isModuleCardVisibleForActivity("vanSalesModuleEnabled", van, {
        features: [],
      }),
    ).toBe(true);
    expect(
      isModuleCardVisibleForActivity("storefrontModuleEnabled", van, {
        features: [],
      }),
    ).toBe(true);
    expect(
      isModuleCardVisibleForActivity("inventoryModuleEnabled", van, {
        features: [],
      }),
    ).toBe(true);
    // Own activity and granted add-ons keep their card.
    expect(
      isModuleCardVisibleForActivity("enablePharmacyModule", s("pharmacy"), {
        features: [],
      }),
    ).toBe(true);
    expect(
      isModuleCardVisibleForActivity(
        "manufacturingModuleEnabled",
        s("restaurant"),
        { features: ["manufacturing"] },
      ),
    ).toBe(true);
    expect(
      isModuleCardVisibleForActivity(
        "manufacturingModuleEnabled",
        s("restaurant", { manufacturingModuleEnabled: true }),
        { features: [] },
      ),
    ).toBe(true);
    expect(
      isModuleCardVisibleForActivity(
        "weightedBarcodeEnabled",
        s("supermarket", { posModuleEnabled: true }),
        { features: [] },
      ),
    ).toBe(true);
    expect(
      isModuleCardVisibleForActivity(
        "weightedBarcodeEnabled",
        s("contracting"),
        { features: [] },
      ),
    ).toBe(false);
    expect(
      isModuleCardVisibleForActivity(
        "weightedBarcodeEnabled",
        s("maritime_freight"),
        { features: [] },
      ),
    ).toBe(false);
    expect(
      isModuleCardVisibleForActivity(
        "deliveryRepsModuleEnabled",
        s("warehousing"),
        { features: [] },
      ),
    ).toBe(false);
    expect(
      isModuleCardVisibleForActivity(
        "deliveryRepsModuleEnabled",
        s("pharmacy"),
        { features: [] },
      ),
    ).toBe(true);
  });
  it("settings sections follow the recorded activity, not module switches", () => {
    const allOn = {
      contractingModuleEnabled: true,
      maritimeFreightModuleEnabled: true,
      manufacturingModuleEnabled: true,
      restaurantModuleEnabled: true,
      enableMobileStoreFeatures: true,
      clothingModuleEnabled: true,
    };
    for (const v of ["contracting", "maritime", "manufacturing", "restaurant", "maintenance", "clothing"] as const) {
      expect(isSettingsVerticalVisible(v, s("wholesale_van", allOn))).toBe(false);
    }
    expect(isSettingsVerticalVisible("contracting", s("contracting"))).toBe(true);
    expect(isSettingsVerticalVisible("maritime", s("maritime_freight"))).toBe(true);
    expect(isSettingsVerticalVisible("manufacturing", s("manufacturing"))).toBe(true);
    expect(isSettingsVerticalVisible("maintenance", s("maintenance"))).toBe(true);
    expect(isSettingsVerticalVisible("contracting", s("maritime_freight", allOn))).toBe(false);
    expect(isSettingsVerticalVisible("contracting", s("retail_general", allOn))).toBe(true);
    expect(isSettingsVerticalVisible("contracting", s("retail_general"))).toBe(false);
    expect(isSettingsVerticalVisible("maintenance", {})).toBe(false);
  });
});

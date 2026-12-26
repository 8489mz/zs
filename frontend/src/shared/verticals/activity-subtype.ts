/**
 * The one subtype signal for wrong-box visibility decisions.
 *
 * resolveCurrentVertical collapses the retail subtypes (clothing,
 * supermarket, spices, perfumes, auto_parts, ...) into
 * 'retail_general', so a screen that must tell a clothes shop from a
 * market cannot read the vertical. The recorded activity itself
 * carries the subtype: the settings read stamps activityType with
 * the industry-profile key (clothing / supermarket / spices /
 * perfumes / restaurant / pharmacy / ...), businessIndustry is the
 * stored form spelling, and the tenant row carries activityType.
 * Module switches are add-on signals, never identity: they widen a
 * predicate (a retail shop with the restaurant module on gets the
 * kitchen box) without renaming the subtype.
 *
 * Unknown / unrecorded activity resolves to 'unknown' and is treated
 * as generic retail by every predicate below: food-platform channels
 * stay hidden without a market/attar/restaurant/pharmacy signal, the
 * weighted-barcode default stays off (the PLU button follows the
 * stored setting only), variant tabs fall back to sizes + custom,
 * and the delivery-reps tab stays visible (free reps are a commerce
 * default; only the named non-commerce activities hide it).
 */

export type ActivitySubtype =
  | "retail_general"
  | "clothing"
  | "supermarket"
  | "spices"
  | "perfumes"
  | "restaurant"
  | "pharmacy"
  | "maintenance"
  | "wholesale_van"
  | "warehousing"
  | "manufacturing"
  | "contracting"
  | "maritime"
  | "services"
  | "import_export"
  | "auto_parts"
  | "appliances_installments"
  | "ecommerce"
  | "unknown";

type SettingsLike = Record<string, any> | null | undefined;
type TenantLike = Record<string, any> | null | undefined;

const ALIASES: Record<string, ActivitySubtype> = {
  retail: "retail_general",
  retail_general: "retail_general",
  general: "retail_general",
  store: "retail_general",
  commerce: "retail_general",
  clothing: "clothing",
  fashion: "clothing",
  apparel: "clothing",
  supermarket: "supermarket",
  grocery: "supermarket",
  market: "supermarket",
  spices: "spices",
  attar: "spices",
  perfumes: "perfumes",
  cosmetics: "perfumes",
  restaurant: "restaurant",
  cafe: "restaurant",
  pharmacy: "pharmacy",
  maintenance: "maintenance",
  electronics: "maintenance",
  repair: "maintenance",
  wholesale_van: "wholesale_van",
  wholesale: "wholesale_van",
  distribution: "wholesale_van",
  warehousing: "warehousing",
  warehouse: "warehousing",
  wms: "warehousing",
  manufacturing: "manufacturing",
  production: "manufacturing",
  contracting: "contracting",
  construction: "contracting",
  maritime: "maritime",
  maritime_freight: "maritime",
  freight: "maritime",
  shipping: "maritime",
  services: "services",
  consulting: "services",
  import_export: "import_export",
  import: "import_export",
  auto_parts: "auto_parts",
  appliances_installments: "appliances_installments",
  installments: "appliances_installments",
  ecommerce: "ecommerce",
  storefront: "ecommerce",
};

function normalizeSubtype(raw: unknown): ActivitySubtype | null {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^"|"$/g, "");
  if (!value) return null;
  if (ALIASES[value]) return ALIASES[value];
  if (
    value.includes("ملابس") ||
    value.includes("أزياء") ||
    value.includes("احذية") ||
    value.includes("أحذية")
  )
    return "clothing";
  if (value.includes("سوبر") || value.includes("بقالة")) return "supermarket";
  if (
    value.includes("عطارة") ||
    value.includes("بهارات") ||
    value.includes("محامص")
  )
    return "spices";
  if (value.includes("عطور") || value.includes("تجميل")) return "perfumes";
  if (value.includes("صيدل")) return "pharmacy";
  if (value.includes("صيانة")) return "maintenance";
  if (value.includes("مقاول")) return "contracting";
  if (value.includes("شحن") || value.includes("ملاحة")) return "maritime";
  if (value.includes("تصنيع") || value.includes("مصنع")) return "manufacturing";
  if (value.includes("مخازن") || value.includes("مستودع")) return "warehousing";
  if (value.includes("توزيع") || value.includes("مناديب"))
    return "wholesale_van";
  if (value.includes("استيراد") || value.includes("تصدير"))
    return "import_export";
  if (value.includes("قطع غيار")) return "auto_parts";
  if (value.includes("تقسيط")) return "appliances_installments";
  return "unknown";
}

export function resolveActivitySubtype(
  settings?: SettingsLike,
  tenant?: TenantLike,
): ActivitySubtype {
  // activityType is the profile key the settings read stamps from the
  // recorded tenant activity; businessIndustry is the stored form
  // spelling and may lag an activity switch, so it is read last. A
  // generic spelling never masks a specific one from another source.
  const candidates = [
    settings?.activityType,
    tenant?.activityType,
    settings?.businessIndustry,
    tenant?.pillar,
  ];
  let generic: ActivitySubtype | null = null;
  for (const candidate of candidates) {
    const subtype = normalizeSubtype(candidate);
    if (!subtype) continue;
    if (subtype === "retail_general" || subtype === "unknown") {
      generic = generic ?? subtype;
      continue;
    }
    return subtype;
  }
  return generic ?? "unknown";
}

const flagOn = (value: unknown) =>
  value === true || value === "true" || value === 1 || value === "1";

export function isRestaurantActivity(
  settings?: SettingsLike,
  tenant?: TenantLike,
): boolean {
  return (
    resolveActivitySubtype(settings, tenant) === "restaurant" ||
    flagOn(settings?.restaurantModuleEnabled)
  );
}

export function isPharmacyActivity(
  settings?: SettingsLike,
  tenant?: TenantLike,
): boolean {
  return (
    resolveActivitySubtype(settings, tenant) === "pharmacy" ||
    flagOn(settings?.enablePharmacyModule) ||
    flagOn(settings?.pharmacyModuleEnabled)
  );
}

export function isMaintenanceActivity(
  settings?: SettingsLike,
  tenant?: TenantLike,
): boolean {
  return (
    resolveActivitySubtype(settings, tenant) === "maintenance" ||
    flagOn(settings?.enableMobileStoreFeatures)
  );
}

export function isVanActivity(
  settings?: SettingsLike,
  tenant?: TenantLike,
): boolean {
  return (
    resolveActivitySubtype(settings, tenant) === "wholesale_van" ||
    flagOn(settings?.vanSalesModuleEnabled)
  );
}

/** Clothes subtype, or clothing variants switched on as an add-on. */
export function isClothingVariantsEnabled(
  settings?: SettingsLike,
  tenant?: TenantLike,
): boolean {
  return (
    resolveActivitySubtype(settings, tenant) === "clothing" ||
    flagOn(settings?.clothingModuleEnabled) ||
    settings?.defaultProductKind === "fashion"
  );
}

/**
 * Food-platform delivery channels (Talabat and friends) belong to
 * restaurant / market / attar / pharmacy by default. Every other
 * activity — clothes, maintenance, van, warehousing, manufacturing,
 * contracting, maritime and generic-unknown retail — hides them.
 * There is no existing off-by-default delivery setting that fits an
 * opt-in, so this stays an activity gate only.
 */
export function showFoodPlatformChannels(
  settings?: SettingsLike,
  tenant?: TenantLike,
): boolean {
  const subtype = resolveActivitySubtype(settings, tenant);
  return (
    subtype === "restaurant" ||
    subtype === "supermarket" ||
    subtype === "spices" ||
    subtype === "pharmacy" ||
    flagOn(settings?.restaurantModuleEnabled) ||
    flagOn(settings?.enablePharmacyModule) ||
    flagOn(settings?.pharmacyModuleEnabled)
  );
}

/**
 * Prospective weighted-barcode default when nothing is stored:
 * market / attar / restaurant on; clothes, maintenance, pharmacy,
 * van, generic and every non-commerce activity off. A stored value
 * always wins — this only fills an unset key.
 */
export function weightedBarcodeDefaultOn(
  settings?: SettingsLike,
  tenant?: TenantLike,
): boolean {
  const subtype = resolveActivitySubtype(settings, tenant);
  return (
    subtype === "supermarket" ||
    subtype === "spices" ||
    subtype === "restaurant"
  );
}

/** The clothing item-kind filter in the pricing centre. */
export function showClothingPricingFilter(
  settings?: SettingsLike,
  tenant?: TenantLike,
): boolean {
  return isClothingVariantsEnabled(settings, tenant);
}

export type VariantTemplateKey = "fashion" | "scents" | "sizes" | "custom";

/**
 * Variant-builder tabs per activity, always ending in the general
 * custom tab: clothes get sizes/colors/models, attar and perfumes
 * get scents/flavours plus weights, market and generic retail get
 * sizes/capacities plus custom, everything else custom only.
 */
export function variantTemplatesFor(
  settings?: SettingsLike,
  tenant?: TenantLike,
): VariantTemplateKey[] {
  const subtype = resolveActivitySubtype(settings, tenant);
  if (subtype === "clothing" || flagOn(settings?.clothingModuleEnabled))
    return ["fashion", "custom"];
  if (subtype === "spices" || subtype === "perfumes")
    return ["scents", "sizes", "custom"];
  if (
    subtype === "supermarket" ||
    subtype === "retail_general" ||
    subtype === "unknown" ||
    subtype === "ecommerce"
  ) {
    return ["sizes", "custom"];
  }
  return ["custom"];
}

export function defaultVariantTemplate(
  settings?: SettingsLike,
  tenant?: TenantLike,
): VariantTemplateKey {
  return variantTemplatesFor(settings, tenant)[0];
}

/**
 * Free delivery reps are a commerce default: visible for retail,
 * market, attar, clothes, restaurant, pharmacy, maintenance and van;
 * hidden for manufacturing, contracting, maritime and pure
 * warehousing.
 */
export function showDeliveryRepsTab(
  settings?: SettingsLike,
  tenant?: TenantLike,
): boolean {
  const subtype = resolveActivitySubtype(settings, tenant);
  return !["manufacturing", "contracting", "maritime", "warehousing"].includes(
    subtype,
  );
}

const ACTIVITY_CARD_OWNER: Record<
  string,
  { subtypes: ActivitySubtype[]; feature?: string }
> = {
  restaurantModuleEnabled: { subtypes: ["restaurant"], feature: "restaurant" },
  posShowCartMeta: { subtypes: ["restaurant"], feature: "restaurant" },
  clothingModuleEnabled: { subtypes: ["clothing"], feature: "clothing" },
  enablePharmacyModule: { subtypes: ["pharmacy"], feature: "pharmacy" },
  contractingModuleEnabled: {
    subtypes: ["contracting"],
    feature: "contracting",
  },
  maritimeFreightModuleEnabled: {
    subtypes: ["maritime"],
    feature: "maritime_freight",
  },
  manufacturingModuleEnabled: {
    subtypes: ["manufacturing"],
    feature: "manufacturing",
  },
  importModuleEnabled: { subtypes: ["import_export"], feature: "import" },
  enableMobileStoreFeatures: {
    subtypes: ["maintenance"],
    feature: "maintenance",
  },
  servicesModuleEnabled: { subtypes: ["services", "maintenance"], feature: "services" },
  vanSalesModuleEnabled: { subtypes: ["wholesale_van"], feature: "vanSales" },
};

/**
 * Module-card visibility for tenant-facing grids: another activity's
 * card is hidden entirely (a van tenant sees no pharmacy,
 * manufacturing or restaurant card), while general add-ons
 * (storefront, loyalty, branches, advanced warehousing and the rest
 * of the non-activity catalog) may still show upgrade-locked. A card
 * stays when the tenant's own activity owns it, when the plan grants
 * its feature (an installed add-on), or when it is already switched
 * on. Weighted barcode is a POS/commerce card: hidden for van,
 * warehousing and the non-commerce activities, and when POS is off.
 */
export function isModuleCardVisibleForActivity(
  key: string,
  settings?: SettingsLike,
  tenant?: TenantLike,
): boolean {
  const subtype = resolveActivitySubtype(settings, tenant);
  if (key === "weightedBarcodeEnabled") {
    if (
      [
        "contracting",
        "maritime",
        "manufacturing",
        "warehousing",
        "wholesale_van",
        "services",
        "import_export",
      ].includes(subtype)
    ) {
      return false;
    }
    return settings?.posModuleEnabled !== false;
  }
  if (key === "deliveryRepsModuleEnabled") {
    return showDeliveryRepsTab(settings, tenant);
  }
  const owner = ACTIVITY_CARD_OWNER[key];
  if (!owner) return true;
  if (owner.subtypes.includes(subtype)) return true;
  if (
    owner.feature &&
    Array.isArray(tenant?.features) &&
    tenant.features.includes(owner.feature)
  )
    return true;
  return flagOn(settings?.[key]);
}

/**
 * Settings-section visibility per activity (INV-SETTINGS-ACTIVITY-ONLY):
 * a recorded specific activity sees only its own vertical settings
 * sections — a van tenant on an all-modules package must not see
 * contracting / maritime / manufacturing / maintenance settings just
 * because those module switches are on. Module switches are package
 * add-on gates, never identity. Only a generic/unrecorded activity
 * falls back to the module switch, so legacy tenants with no
 * recorded activity keep reaching their sections.
 */
export type SettingsVertical =
  | "contracting"
  | "maritime"
  | "manufacturing"
  | "restaurant"
  | "pharmacy"
  | "clothing"
  | "maintenance"
  | "auto_parts"
  | "services"
  | "import_export";

const SETTINGS_VERTICAL_FLAG: Record<SettingsVertical, string[]> = {
  contracting: ["contractingModuleEnabled"],
  maritime: ["maritimeFreightModuleEnabled"],
  manufacturing: ["manufacturingModuleEnabled"],
  restaurant: ["restaurantModuleEnabled"],
  pharmacy: ["enablePharmacyModule", "pharmacyModuleEnabled"],
  clothing: ["clothingModuleEnabled"],
  maintenance: ["enableMobileStoreFeatures"],
  auto_parts: ["autoPartsModuleEnabled"],
  services: ["servicesModuleEnabled"],
  import_export: ["importModuleEnabled"],
};

export function isSettingsVerticalVisible(
  vertical: SettingsVertical,
  settings?: SettingsLike,
  tenant?: TenantLike,
): boolean {
  const subtype = resolveActivitySubtype(settings, tenant);
  if (subtype === vertical) return true;
  if (subtype !== "unknown" && subtype !== "retail_general") return false;
  if (vertical === "clothing" && settings?.defaultProductKind === "fashion")
    return true;
  return SETTINGS_VERTICAL_FLAG[vertical].some((key) => flagOn(settings?.[key]));
}

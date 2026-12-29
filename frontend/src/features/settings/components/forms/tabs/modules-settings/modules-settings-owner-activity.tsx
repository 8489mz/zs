import { useTranslation } from "react-i18next";
import type { UseFormReturn } from "react-hook-form";
import type {
  SettingsFormInput,
  SettingsFormOutput,
} from "@/features/settings/schemas/settings.schema";
import { FormSection } from "@/shared/components/form-section";
import {
  isSettingsVerticalVisible,
  resolveActivitySubtype,
} from "@/shared/verticals/activity-subtype";

interface ModulesSettingsOwnerActivityProps {
  form: UseFormReturn<SettingsFormInput, undefined, SettingsFormOutput>;
  disabled: boolean;
  /** Recorded activity (tenant row first, then the form spelling). */
  activityType?: string;
}

/**
 * Owner-open activity settings: the few activity switches the shop
 * owner manages himself, outside the platform-only manual module
 * grid — weighted barcode for POS/commerce, the technician
 * commission rate for maintenance, and the default product kind for
 * clothing. Module entitlement itself stays platform-managed.
 */
export function ModulesSettingsOwnerActivity({
  form,
  disabled,
  activityType,
}: ModulesSettingsOwnerActivityProps) {
  const { t } = useTranslation();
  const settingsLike = {
    activityType,
    businessIndustry: form.watch("businessIndustry"),
    clothingModuleEnabled: form.watch("clothingModuleEnabled"),
    enableMobileStoreFeatures: form.watch("enableMobileStoreFeatures"),
    defaultProductKind: form.watch("defaultProductKind"),
  };
  const subtype = resolveActivitySubtype(settingsLike);
  const showWeighted =
    ![
      "contracting",
      "maritime",
      "manufacturing",
      "warehousing",
      "wholesale_van",
      "services",
      "import_export",
    ].includes(subtype) && form.watch("posModuleEnabled") !== false;
  const showCommission = isSettingsVerticalVisible("maintenance", settingsLike);
  const showClothing = isSettingsVerticalVisible("clothing", settingsLike);

  if (!showWeighted && !showCommission && !showClothing) return null;

  return (
    <div style={{ marginTop: "14px" }}>
      <FormSection
        title={t(
          "settings.forms.tabs.modules_settings_tab.owner_activity_title",
          "إعدادات نشاطك",
        )}
        description={
          <>
            {t(
              "settings.forms.tabs.modules_settings_tab.owner_activity_desc",
              "إعدادات تشغيلية خاصة بنشاطك يمكنك تعديلها مباشرةً.",
            )}
          </>
        }
      >
        <div className="document-prototype-grid compact-grid-2">
          {showWeighted && (
            <div className="field">
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  cursor: "pointer",
                  fontWeight: 700,
                }}
              >
                <input
                  type="checkbox"
                  {...form.register("weightedBarcodeEnabled")}
                  disabled={disabled}
                />
                <span>
                  {t(
                    "settings.forms.tabs.modules_settings_tab.owner_weighted",
                    "باركود الميزان (PLU)",
                  )}
                </span>
              </label>
              <small className="muted">
                {t(
                  "settings.forms.tabs.modules_settings_tab.owner_weighted_hint",
                  "باركود مضمّن فيه الوزن أو السعر مباشرةً للأوزان.",
                )}
              </small>
            </div>
          )}
          {showCommission && (
            <div className="field">
              <label>
                {t(
                  "settings.forms.tabs.modules_settings_tab.owner_commission",
                  "نسبة عمولة فني الصيانة من صافي المصنعية (%)",
                )}
              </label>
              <input inputMode="decimal"
                type="number"
                min="0"
                max="100"
                step="1"
                className="purchase-prototype-field-input"
                {...form.register("technicianCommissionRate")}
                disabled={disabled}
                placeholder="30"
              />
            </div>
          )}
          {showClothing && (
            <div className="field">
              <label>
                {t(
                  "settings.forms.tabs.modules_settings_tab.owner_default_kind",
                  "النمط الافتراضي عند إضافة صنف",
                )}
              </label>
              <select
                className="purchase-prototype-field-input"
                {...form.register("defaultProductKind")}
                disabled={disabled}
              >
                <option value="standard">
                  {t(
                    "settings.forms.tabs.modules_settings_tab.owner_kind_standard",
                    "صنف عادي (بسيط بدون متغيرات)",
                  )}
                </option>
                <option value="fashion">
                  {t(
                    "settings.forms.tabs.modules_settings_tab.owner_kind_fashion",
                    "صنف بمتغيرات (مقاسات / ألوان / موديلات)",
                  )}
                </option>
              </select>
              <small className="muted">
                {t(
                  "settings.forms.tabs.modules_settings_tab.owner_sizes_hint",
                  "المقاسات الافتراضية (S..2XL وغيرها) تظهر كقوالب جاهزة داخل منشئ المتغيرات.",
                )}
              </small>
            </div>
          )}
        </div>
      </FormSection>
    </div>
  );
}

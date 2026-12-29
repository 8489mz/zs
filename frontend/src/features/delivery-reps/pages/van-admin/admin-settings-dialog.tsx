import { useTranslation } from 'react-i18next';
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { dropUnchangedSettings, settingsApi } from '@/features/settings';
import { queryKeys } from '@/app/query-keys';
import { vanSettingsDrafts, vanSettingsPayload } from '@/features/delivery-reps/utils/van-settings-draft';
import { toast } from '@/shared/components/system-alert';

export interface AdminSettingsDialogProps {
  discountCapDraft: number;
  isSavingSettings: boolean;
  isSettingsModalOpen: boolean;
  setDiscountCapDraft: Dispatch<SetStateAction<number>>;
  setIsSavingSettings: Dispatch<SetStateAction<boolean>>;
  setIsSettingsModalOpen: Dispatch<SetStateAction<boolean>>;
}

export function AdminSettingsDialog({
  discountCapDraft,
  isSavingSettings,
  isSettingsModalOpen,
  setDiscountCapDraft,
  setIsSavingSettings,
  setIsSettingsModalOpen,
}: AdminSettingsDialogProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  // INV-VAN-REP-DISCOUNT-CAP-RANGE: the cap is a percent, 0–100. No
  // silent clamp anywhere: an out-of-range draft shows the range
  // error inline and the save button stays disabled until it is fixed.
  const capOutOfRange = !Number.isFinite(discountCapDraft) || discountCapDraft < 0 || discountCapDraft > 100;
  // Week-1 feature lock toggles: default off; only an explicit admin
  // save with the box ticked enables Pre-Sales / BOGO / auto
  // commission. The backend enforces the same settings.
  const { data: featureSettings, isSuccess: settingsLoaded } = useQuery({
    queryKey: ['van-settlement-settings'],
    queryFn: () => settingsApi.settings(),
  });
  const [blindCountDraft, setBlindCountDraft] = useState(false);
  const [blindCashDraft, setBlindCashDraft] = useState(false);
  const [showTargetsDraft, setShowTargetsDraft] = useState(true);
  const [preSalesDraft, setPreSalesDraft] = useState(false);
  const [bogoDraft, setBogoDraft] = useState(false);
  const [autoCommissionDraft, setAutoCommissionDraft] = useState(false);
  useEffect(() => {
    if (featureSettings) {
      const stored = vanSettingsDrafts(featureSettings);
      setBlindCountDraft(stored.blindCount);
      setBlindCashDraft(stored.blindCash);
      setShowTargetsDraft(stored.showTargets);
      setPreSalesDraft(stored.preSales);
      setBogoDraft(stored.bogo);
      setAutoCommissionDraft(stored.autoCommission);
    }
  }, [featureSettings]);
  const featureToggles = [
    {
      key: 'preSales',
      label: 'تفعيل البيع المسبق (Pre-Sales) والحجز والتسليم',
      hint: 'معطل افتراضياً في الأسبوع الأول: البيع والتسليم من السيارة مباشرة فقط.',
      checked: preSalesDraft,
      onChange: setPreSalesDraft,
    },
    {
      key: 'bogo',
      label: 'تفعيل عروض البونص المجاني (BOGO)',
      hint: 'معطل افتراضياً: البونص العيني مسموح بس ضمن عرض BOGO مفعّل من الإدارة.',
      checked: bogoDraft,
      onChange: setBogoDraft,
    },
    {
      key: 'autoCommission',
      label: 'تفعيل صرف العمولة التلقائي',
      hint: 'معطل افتراضياً: العمولات تُراجَع يدوياً وتُسجَّل من دفتر المندوب المالي.',
      checked: autoCommissionDraft,
      onChange: setAutoCommissionDraft,
    },
  ];
  return (
    <StandardDialog
      open={isSettingsModalOpen}
      onClose={() => setIsSettingsModalOpen(false)}
      title={t('delivery_reps.van_sales_admin_management_page.s49', "إعدادات الرقابة وتصفية رحلات الفان")}
      subtitle={t('delivery_reps.van_sales_admin_management_page.s50', "التحكم في تصفية ورديات المناديب وسقف الخصم وخصائص التوزيع")}
      width="540px"
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: '16px',
          padding: '4px 0',
        }}
        dir="rtl"
      >
        {([
          { key: 'blindCount', label: 'حجب كمية الجرد', hint: 'اختياري (مغلق افتراضياً): يعرض أسماء الأصناف فقط ويبدأ العدّ من صفر، ويظهر الفرق للمشرف فقط.', checked: blindCountDraft, onChange: setBlindCountDraft },
          { key: 'blindCash', label: 'حجب كاش اليومية', hint: 'اختياري (مغلق افتراضياً): يدخل المندوب النقدية المعدودة دون إظهار المتوقع، ويظهر الفرق للمشرف فقط مع بقاء سجل اليوم ظاهراً.', checked: blindCashDraft, onChange: setBlindCashDraft },
          { key: 'showTargets', label: 'إظهار هدف المندوب الشهري', hint: 'مفعل افتراضياً: يعرض شريط تقدم هدف البيع والتحصيل لدى المندوب.', checked: showTargetsDraft, onChange: setShowTargetsDraft },
        ]).map((toggle) => (
          <div key={toggle.key} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 14px', borderRadius: '10px', border: '1px solid #e2e8f0', backgroundColor: '#f8fafc', gap: '12px' }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: '13px', fontWeight: 800, color: '#0f172a', marginBottom: '3px' }}>{toggle.label}</div>
              <div style={{ fontSize: '11px', color: '#64748b', lineHeight: 1.5 }}>{toggle.hint}</div>
            </div>
            <input type="checkbox" checked={toggle.checked} disabled={!settingsLoaded} onChange={(e) => toggle.onChange(e.target.checked)} style={{ width: '20px', height: '20px', cursor: 'pointer', accentColor: '#170e5e' }} />
          </div>
        ))}

        {/* Setting 1.6: Rep Discount Cap (INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING) */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            padding: '12px 14px',
            borderRadius: '10px',
            border: capOutOfRange ? '1px solid #dc2626' : '1px solid #e2e8f0',
            backgroundColor: '#f8fafc',
            gap: '6px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px' }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: '13px', fontWeight: 800, color: '#0f172a', marginBottom: '3px' }}>
                {t('delivery_reps.van_sales_admin_management_page.s65', "سقف خصم المندوب %")}
              </div>
              <div style={{ fontSize: '11px', color: '#64748b', lineHeight: 1.5 }}>
                {t('delivery_reps.van_sales_admin_management_page.s66', "الحد الأقصى لخصم المندوب على كل صنف لوحده وعلى إجمالي الفاتورة (سطور + فاتورة). الافتراضي 5%. فوق الحد الفاتورة بتتقفل والمندوب يقلل الخصم. صفر يعني منع الخصم تماماً.")}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
              <input inputMode="decimal"
                type="text"
                min={0}
                max={100}
                value={discountCapDraft}
                onChange={(e) => setDiscountCapDraft(Number(e.target.value))}
                style={{ width: '56px', height: '28px', padding: '1px 6px', fontSize: '13px', fontWeight: 800, textAlign: 'center', border: capOutOfRange ? '1px solid #dc2626' : '1px solid #cbd5e1', borderRadius: '6px' }}
              />
              <span style={{ fontSize: '13px', fontWeight: 800, color: '#170e5e' }}>%</span>
            </div>
          </div>
          {capOutOfRange ? (
            <div style={{ fontSize: '11.5px', color: '#dc2626', fontWeight: 700 }}>
              {t('delivery_reps.van_sales_admin_management_page.s67', "سقف خصم المناديب يجب أن يكون بين 0 و 100%")}
            </div>
          ) : null}
        </div>

        {featureToggles.map((toggle) => (
          <div
            key={toggle.key}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              padding: '12px 14px',
              borderRadius: '10px',
              border: '1px solid #e2e8f0',
              backgroundColor: '#f8fafc',
              gap: '12px',
            }}
          >
            <div style={{ flex: 1 }}>
              <div
                style={{
                  fontSize: '13px',
                  fontWeight: 800,
                  color: '#0f172a',
                  marginBottom: '3px',
                }}
              >
                {toggle.label}
              </div>
              <div style={{ fontSize: '11px', color: '#64748b', lineHeight: 1.5 }}>{toggle.hint}</div>
            </div>
            <input
              type="checkbox"
              checked={toggle.checked}
              disabled={!settingsLoaded}
              onChange={(e) => toggle.onChange(e.target.checked)}
              style={{
                width: '20px',
                height: '20px',
                cursor: 'pointer',
                accentColor: '#170e5e',
                marginTop: '2px',
              }}
            />
          </div>
        ))}

        {/* Manager Approval PIN: single place is Settings > Security.
            This modal no longer edits it; it only points there. */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
            padding: '12px 14px',
            borderRadius: '10px',
            border: '1px solid #e2e8f0',
            backgroundColor: '#ffffff',
          }}
        >
          <label style={{ fontSize: '12px', fontWeight: 800, color: '#0f172a' }}>
            {t('delivery_reps.van_sales_admin_management_page.s57', "رمز اعتماد المدير (Manager Approval PIN):")}
          </label>
          <div style={{ fontSize: '10.5px', color: '#64748b' }}>
            {t('delivery_reps.van_sales_admin_management_page.s58', "يستخدم لاعتماد التصفية الميدانية بس (بيع الفان من غير رمز مشرف)، ويتم ضبطه من مكان واحد فقط: الإعدادات > الأمان والنسخ الاحتياطي > رمز اعتماد المدير.")}
          </div>
        </div>

        {/* Actions */}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '6px' }}>
          <Button
            variant="secondary"
            onClick={() => setIsSettingsModalOpen(false)}
            disabled={isSavingSettings}
          >
            {t('delivery_reps.van_sales_admin_management_page.s60', "إلغاء")}
          </Button>
          <Button
            variant="primary"
            onClick={async () => {
              if (!featureSettings) return;
              const changes = dropUnchangedSettings(
                vanSettingsPayload({
                  blindCount: blindCountDraft,
                  blindCash: blindCashDraft,
                  showTargets: showTargetsDraft,
                  discountCap: discountCapDraft,
                  preSales: preSalesDraft,
                  bogo: bogoDraft,
                  autoCommission: autoCommissionDraft,
                }),
                vanSettingsPayload(vanSettingsDrafts(featureSettings)),
              );
              if (Object.keys(changes).length === 0) {
                setIsSettingsModalOpen(false);
                return;
              }
              setIsSavingSettings(true);
              try {
                await settingsApi.update(changes);
                await queryClient.invalidateQueries({
                  queryKey: ['van-settlement-settings'],
                });
                await queryClient.invalidateQueries({
                  queryKey: ['van-sales-active-trip'],
                });
                // The general settings screen and the POS read the same keys.
                await queryClient.invalidateQueries({ queryKey: queryKeys.settings });
                await queryClient.invalidateQueries({ queryKey: queryKeys.posSettings });
                toast.success(t('delivery_reps.van_sales_admin_management_page.s61', "تم حفظ إعدادات تصفية الفان والرقابة بنجاح"));
                setIsSettingsModalOpen(false);
              } catch (err: any) {
                toast.error(err?.message || t('delivery_reps.van_sales_admin_management_page.s62', "حدث خطأ أثناء حفظ الإعدادات"));
              } finally {
                setIsSavingSettings(false);
              }
            }}
            disabled={isSavingSettings || capOutOfRange || !settingsLoaded}
            style={{
              backgroundColor: '#170e5e',
              color: '#ffffff',
              fontWeight: 800,
            }}
          >
            {isSavingSettings ? t('delivery_reps.van_sales_admin_management_page.s63', "جاري الحفظ...") : t('delivery_reps.van_sales_admin_management_page.s64', "حفظ الإعدادات")}
          </Button>
        </div>
      </div>
    </StandardDialog>
  );
}

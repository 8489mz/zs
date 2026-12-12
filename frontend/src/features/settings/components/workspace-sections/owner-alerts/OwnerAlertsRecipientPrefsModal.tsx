import { useEffect, useState } from 'react';
import { Button } from '@/shared/ui/button';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { toast } from '@/shared/components/system-alert';
import { LockIcon } from '@/shared/components/icons/AppIcons';
import {
  ownerAlertsApi,
  type OwnerAlertPrefKey,
  type OwnerAlertPrefs,
  type OwnerAlertRecipientDto,
  type OwnerAlertRecipientRole,
  type OwnerAlertSettingsDto,
} from '@/features/settings/api/owner-alerts.api';

interface OwnerAlertsRecipientPrefsModalProps {
  recipient: OwnerAlertRecipientDto | null;
  settings: OwnerAlertSettingsDto;
  onClose: () => void;
  onSaved: () => void;
}

const PREF_ITEMS: Array<{ key: OwnerAlertPrefKey; label: string; group: 'fraud' | 'reports' }> = [
  { key: 'sale_cancelled', label: 'إلغاء فاتورة بيع', group: 'fraud' },
  { key: 'sale_edited', label: 'تعديل فاتورة بيع', group: 'fraud' },
  { key: 'manual_discount', label: 'خصم يدوي فوق الحد', group: 'fraud' },
  { key: 'below_cost', label: 'بيع تحت التكلفة / تعديل السعر', group: 'fraud' },
  { key: 'cash_return', label: 'مرتجع / استبدال نقدي', group: 'fraud' },
  { key: 'stock_adjustment', label: 'تعديل مخزون / تالف', group: 'fraud' },
  { key: 'velocity', label: 'تكرار العمليات داخل الوردية', group: 'fraud' },
  { key: 'shift_shortage', label: 'عجز الوردية', group: 'fraud' },
  { key: 'shift_digest', label: 'ملخص الوردية (Z-Report)', group: 'reports' },
  { key: 'daily_digest', label: 'الملخص التنفيذي اليومي', group: 'reports' },
  { key: 'morning_brief', label: 'موجز السيولة الصباحي', group: 'reports' },
  { key: 'weekly_pulse', label: 'نبض الأسبوع', group: 'reports' },
  { key: 'late_shift_open', label: 'تأخر فتح الوردية', group: 'reports' },
  { key: 'zero_sale_gap', label: 'سكون الكاشير', group: 'reports' },
  { key: 'stock_replenish', label: 'تزويد المحل من المخازن (كشف التحميل)', group: 'reports' },
  { key: 'stock_purchase_needed', label: 'طلبات الشراء من الموردين', group: 'reports' },
  { key: 'stock_imminent_out', label: 'نواقص وشيكة النفاد', group: 'reports' },
];

function isAllowedForRole(role: OwnerAlertRecipientRole, key: OwnerAlertPrefKey): boolean {
  if (role === 'owner') return true;
  if (role === 'warehouse_keeper') return key === 'stock_replenish';
  if (role === 'purchasing_officer') return key === 'stock_purchase_needed' || key === 'stock_imminent_out';
  return false;
}

function orgDefault(settings: OwnerAlertSettingsDto, key: OwnerAlertPrefKey): boolean {
  switch (key) {
    case 'sale_cancelled':
      return settings.alertOnSaleCancel;
    case 'sale_edited':
      return settings.alertOnSaleEdit;
    case 'manual_discount':
      return settings.alertOnManualDiscount;
    case 'below_cost':
      return settings.alertOnBelowCost;
    case 'cash_return':
      return settings.alertOnReturn;
    case 'stock_adjustment':
      return settings.alertOnNegativeStock;
    case 'shift_digest':
      return settings.alertOnShiftCloseDigest;
    case 'shift_shortage':
      return settings.alertOnShiftShortage;
    case 'velocity':
      return settings.alertOnVelocity;
    case 'daily_digest':
      return settings.dailyDigestEnabled;
    case 'morning_brief':
      return settings.morningBriefEnabled;
    case 'weekly_pulse':
      return settings.weeklyPulseEnabled;
    case 'late_shift_open':
      return settings.lateShiftOpenEnabled;
    case 'zero_sale_gap':
      return settings.zeroSaleGapEnabled;
    case 'stock_replenish':
      return Boolean(settings.stockReplenishAlertEnabled);
    case 'stock_purchase_needed':
      return Boolean(settings.stockPurchaseAlertEnabled);
    case 'stock_imminent_out':
      return Boolean(settings.stockImminentAlertEnabled);
  }
}

export function OwnerAlertsRecipientPrefsModal({
  recipient,
  settings,
  onClose,
  onSaved,
}: OwnerAlertsRecipientPrefsModalProps) {
  const [prefs, setPrefs] = useState<OwnerAlertPrefs>({});
  const [saving, setSaving] = useState(false);

  const role: OwnerAlertRecipientRole = recipient?.recipientRole || 'owner';
  const visibleItems = PREF_ITEMS.filter((item) => isAllowedForRole(role, item.key));

  useEffect(() => {
    if (!recipient) return;
    const initial: OwnerAlertPrefs = {};
    for (const item of PREF_ITEMS) {
      if (!isAllowedForRole(recipient.recipientRole || 'owner', item.key)) continue;
      const own = recipient.notificationPrefs?.[item.key];
      initial[item.key] = typeof own === 'boolean' ? own : orgDefault(settings, item.key);
    }
    setPrefs(initial);
  }, [recipient, settings]);

  const handleSave = async () => {
    if (!recipient) return;
    setSaving(true);
    try {
      const res = await ownerAlertsApi.updateRecipientPrefs(recipient.id, prefs);
      toast.success(
        res.tamperAlertQueued
          ? 'تم حفظ تفضيلات المستلم وتوجيه تنبيه أمان لتوثيق تعطيل تنبيهات المراقبة.'
          : 'تم حفظ تفضيلات إشعارات المستلم بنجاح.',
      );
      onSaved();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'تعذر حفظ تفضيلات المستلم');
    } finally {
      setSaving(false);
    }
  };

  const handleResetToOrgDefaults = () => {
    const reset: OwnerAlertPrefs = {};
    for (const item of visibleItems) {
      reset[item.key] = orgDefault(settings, item.key);
    }
    setPrefs(reset);
  };

  const fraudItems = visibleItems.filter((i) => i.group === 'fraud');
  const reportItems = visibleItems.filter((i) => i.group === 'reports');

  return (
    <StandardDialog
      open={Boolean(recipient)}
      onClose={onClose}
      title={recipient ? `تفضيلات الإشعارات — ${recipient.label}` : 'تفضيلات الإشعارات'}
      subtitle={
        role === 'warehouse_keeper'
          ? 'دور «أمين مخزن» مقيّد أمنياً بكشف التحميل الداخلي فقط بدون أي أرقام مالية أو أسعار.'
          : role === 'purchasing_officer'
            ? 'دور «مسؤول مشتريات» مقيّد أمنياً بطلبات الشراء والنواقص الوشيكة فقط.'
            : 'تتغلب هذه التفضيلات على الإعدادات الافتراضية للمنشأة لهذا المستلم فقط، ويمكن تعديلها أيضاً من داخل تليجرام.'
      }
      width="760px"
      compact
      footerActions={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%', gap: '8px' }}>
          <Button type="button" variant="secondary" onClick={handleResetToOrgDefaults} disabled={saving}>
            تطبيق افتراضي المنشأة
          </Button>
          <div style={{ display: 'flex', gap: '8px' }}>
            <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>
              إلغاء
            </Button>
            <Button type="button" variant="primary" onClick={handleSave} disabled={saving}>
              {saving ? 'جاري الحفظ...' : 'حفظ التفضيلات'}
            </Button>
          </div>
        </div>
      }
    >
      <div style={{ display: 'grid', gridTemplateColumns: fraudItems.length > 0 ? '1fr 1fr' : '1fr', gap: '12px' }}>
        {fraudItems.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#0f172a', marginBottom: '2px' }}>
              تنبيهات كشف التلاعب والوردية
            </div>
            {fraudItems.map((item) => (
              <label
                key={item.key}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '7px 10px',
                  borderRadius: '8px',
                  border: '1px solid #e2e8f0',
                  background: '#f8fafc',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={Boolean(prefs[item.key])}
                  onChange={(e) => setPrefs((p) => ({ ...p, [item.key]: e.target.checked }))}
                />
                <span>{item.label}</span>
              </label>
            ))}
          </div>
        ) : null}

        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#0f172a', marginBottom: '2px' }}>
            {role === 'owner' ? 'التقارير المجدولة وتنبيهات التشغيل والمخزون' : 'التنبيهات المتاحة لهذا الدور'}
          </div>
          {reportItems.map((item) => (
            <label
              key={item.key}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                padding: '7px 10px',
                borderRadius: '8px',
                border: '1px solid #e2e8f0',
                background: '#f8fafc',
                fontSize: '0.8rem',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={Boolean(prefs[item.key])}
                onChange={(e) => setPrefs((p) => ({ ...p, [item.key]: e.target.checked }))}
              />
              <span>{item.label}</span>
            </label>
          ))}

          {role === 'owner' ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                padding: '8px 10px',
                borderRadius: '8px',
                border: '1px solid #cbd5e1',
                background: '#eef2ff',
                color: '#170e5e',
                fontSize: '0.76rem',
                fontWeight: 700,
                marginTop: '4px',
              }}
            >
              <LockIcon size={14} />
              <span>تنبيه التخريب الصامت مقفول أمنياً ولا يمكن تعطيله أبداً.</span>
            </div>
          ) : null}
        </div>
      </div>
    </StandardDialog>
  );
}

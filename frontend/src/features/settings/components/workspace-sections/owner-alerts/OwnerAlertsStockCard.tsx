import { useEffect, useState } from 'react';
import { Button } from '@/shared/ui/button';
import { toast } from '@/shared/components/system-alert';
import { ClockIcon, PackageIcon } from '@/shared/components/icons/AppIcons';
import { ownerAlertsApi, type OwnerAlertSettingsDto } from '@/features/settings/api/owner-alerts.api';

interface OwnerAlertsStockCardProps {
  settings: OwnerAlertSettingsDto;
  timeZone: string;
  onSaved: () => void;
}

const CARD_STYLE = {
  background: '#ffffff',
  border: '1px solid #e2e8f0',
  borderRadius: '14px',
  padding: '20px',
  boxShadow: '0 1px 3px rgba(0,0,0,0.03)',
} as const;

const ROW_STYLE = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  gap: '10px',
  padding: '10px 12px',
  borderRadius: '10px',
  border: '1px solid #e2e8f0',
  background: '#f8fafc',
  flexWrap: 'wrap' as const,
};

const INPUT_STYLE = {
  height: '32px',
  padding: '0 8px',
  borderRadius: '8px',
  border: '1px solid #cbd5e1',
  fontSize: '0.82rem',
  fontWeight: 700,
  background: '#ffffff',
};

export function OwnerAlertsStockCard({ settings, timeZone, onSaved }: OwnerAlertsStockCardProps) {
  const [draft, setDraft] = useState<OwnerAlertSettingsDto>(settings);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  const handleSave = async () => {
    setSaving(true);
    try {
      await ownerAlertsApi.updateSettings({
        stockReplenishAlertEnabled: draft.stockReplenishAlertEnabled,
        stockPurchaseAlertEnabled: draft.stockPurchaseAlertEnabled,
        stockImminentAlertEnabled: draft.stockImminentAlertEnabled,
        stockZeroFastAlertEnabled: draft.stockZeroFastAlertEnabled,
        stockAlertTimeAm: draft.stockAlertTimeAm || '10:00',
        stockAlertTimePm: draft.stockAlertTimePm ? draft.stockAlertTimePm : null,
        stockImminentDaysThreshold: Number(draft.stockImminentDaysThreshold || 5),
        stockTargetCoverDays: Number(draft.stockTargetCoverDays || 4),
      });
      toast.success('تم حفظ إعدادات رادار المخزون والإمداد الذكي بنجاح.');
      onSaved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'تعذر حفظ إعدادات المخزون الذكي');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={CARD_STYLE}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap', marginBottom: '14px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span style={{ width: '3px', height: '16px', background: '#170e5e', borderRadius: '2px', display: 'inline-block' }} />
          <div>
            <h3 style={{ margin: 0, fontSize: '0.98rem', fontWeight: 700, color: '#0f172a' }}>
              رادار المخزون والإمداد الذكي (المحل مقابل المخازن والمشتريات)
            </h3>
            <p style={{ margin: '2px 0 0', fontSize: '0.78rem', color: '#64748b' }}>
              نفس معادلات صفحة إعادة الطلب (/purchases/reorder) بتوقيت المنشأة ({timeZone}) مع دعم Smart Co-Load وعزل صلاحيات أمناء المخازن.
            </p>
          </div>
        </div>
        <Button type="button" variant="primary" disabled={saving} onClick={handleSave}>
          <span>{saving ? 'جاري الحفظ...' : 'حفظ إعدادات المخزون الذكي'}</span>
        </Button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '14px' }}>
        {/* Left: Alert Toggles */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.84rem', fontWeight: 700, color: '#1e293b' }}>
            <PackageIcon size={15} color="#170e5e" />
            <span>حالات تنبيهات المخزون المفعّلة</span>
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={Boolean(draft.stockReplenishAlertEnabled)}
                onChange={(e) => setDraft((p) => ({ ...p, stockReplenishAlertEnabled: e.target.checked }))}
              />
              <span>التزويد الداخلي (تحويل من المخازن للمحل + بالمرة Co-Load)</span>
            </label>
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={Boolean(draft.stockPurchaseAlertEnabled)}
                onChange={(e) => setDraft((p) => ({ ...p, stockPurchaseAlertEnabled: e.target.checked }))}
              />
              <span>طلبات المشتريات من الموردين (نقص حقيقي بالإجمالي مع آخر مورد وتكلفة)</span>
            </label>
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={Boolean(draft.stockImminentAlertEnabled)}
                onChange={(e) => setDraft((p) => ({ ...p, stockImminentAlertEnabled: e.target.checked }))}
              />
              <span>النواقص الوشيكة (أصناف ستنفد قريباً وفق معدل السحب لآخر 14 يوماً)</span>
            </label>
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={Boolean(draft.stockZeroFastAlertEnabled)}
                onChange={(e) => setDraft((p) => ({ ...p, stockZeroFastAlertEnabled: e.target.checked }))}
              />
              <span>تنبيه سريع (كل 30 دقيقة) عند تصفير صنف بالمحل مع وجود رصيد بالمخزن</span>
            </label>
          </div>
        </div>

        {/* Right: Schedule Slots & Cover Thresholds */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.84rem', fontWeight: 700, color: '#1e293b' }}>
            <ClockIcon size={15} color="#170e5e" />
            <span>مواعيد الإرسال المجمّع ومعاملات التغطية</span>
          </div>

          <div style={ROW_STYLE}>
            <span style={{ fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>الموعد الصباحي المجمّع:</span>
            <input
              type="time"
              aria-label="الموعد الصباحي لتنبيهات المخزون"
              style={INPUT_STYLE}
              value={draft.stockAlertTimeAm || '10:00'}
              onChange={(e) => setDraft((p) => ({ ...p, stockAlertTimeAm: e.target.value || '10:00' }))}
            />
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={Boolean(draft.stockAlertTimePm)}
                onChange={(e) => setDraft((p) => ({ ...p, stockAlertTimePm: e.target.checked ? '15:00' : null }))}
              />
              <span>موعد منتصف اليوم (اختياري):</span>
            </label>
            <input
              type="time"
              aria-label="موعد منتصف اليوم لتنبيهات المخزون"
              style={INPUT_STYLE}
              disabled={!draft.stockAlertTimePm}
              value={draft.stockAlertTimePm || ''}
              onChange={(e) => setDraft((p) => ({ ...p, stockAlertTimePm: e.target.value || null }))}
            />
          </div>

          <div style={ROW_STYLE}>
            <span style={{ fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>هدف التغطية عند تزويد المحل (أيام):</span>
            <input inputMode="decimal"
              type="number"
              min={2}
              max={14}
              aria-label="هدف التغطية بالأيام"
              style={{ ...INPUT_STYLE, width: '76px', textAlign: 'center' }}
              value={draft.stockTargetCoverDays ?? 4}
              onChange={(e) => setDraft((p) => ({ ...p, stockTargetCoverDays: Number(e.target.value || 4) }))}
            />
          </div>

          <div style={ROW_STYLE}>
            <span style={{ fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>حد تنبيه النواقص الوشيكة (يكفي أقل من):</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <input inputMode="decimal"
                type="number"
                min={1}
                max={30}
                aria-label="حد النواقص الوشيكة بالأيام"
                style={{ ...INPUT_STYLE, width: '76px', textAlign: 'center' }}
                value={draft.stockImminentDaysThreshold ?? 5}
                onChange={(e) => setDraft((p) => ({ ...p, stockImminentDaysThreshold: Number(e.target.value || 5) }))}
              />
              <span style={{ fontSize: '0.76rem', color: '#475569', fontWeight: 600 }}>يوم</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

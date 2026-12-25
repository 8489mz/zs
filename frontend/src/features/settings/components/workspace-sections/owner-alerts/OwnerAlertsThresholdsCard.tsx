import { useEffect, useState } from 'react';
import { Button } from '@/shared/ui/button';
import { toast } from '@/shared/components/system-alert';
import { LockIcon, SlidersIcon } from '@/shared/components/icons/AppIcons';
import {
  ownerAlertsApi,
  type OwnerAlertSettingsDto,
  type PosBlockingGatesDto,
} from '@/features/settings/api/owner-alerts.api';

interface OwnerAlertsThresholdsCardProps {
  settings: OwnerAlertSettingsDto;
  posBlockingGates: PosBlockingGatesDto;
  currencySymbol: string;
  onSaved: () => void;
}

const CARD_STYLE = {
  background: '#ffffff',
  border: '1px solid #e2e8f0',
  borderRadius: '14px',
  padding: '20px',
  boxShadow: '0 1px 3px rgba(0,0,0,0.03)',
} as const;

const INPUT_STYLE = {
  width: '100px',
  height: '34px',
  padding: '0 8px',
  borderRadius: '8px',
  border: '1px solid #cbd5e1',
  textAlign: 'center' as const,
  fontWeight: 700,
  fontSize: '0.84rem',
};

const ROW_STYLE = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  gap: '12px',
  padding: '10px 12px',
  borderRadius: '10px',
  border: '1px solid #e2e8f0',
  background: '#f8fafc',
} as const;

export function OwnerAlertsThresholdsCard({
  settings,
  posBlockingGates,
  currencySymbol,
  onSaved,
}: OwnerAlertsThresholdsCardProps) {
  const [draft, setDraft] = useState<OwnerAlertSettingsDto>(settings);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await ownerAlertsApi.updateSettings({
        enabled: draft.enabled,
        alertOnSaleCancel: draft.alertOnSaleCancel,
        alertOnReturn: draft.alertOnReturn,
        returnAlertThreshold: Number(draft.returnAlertThreshold),
        alertOnManualDiscount: draft.alertOnManualDiscount,
        manualDiscountAlertPct: Number(draft.manualDiscountAlertPct),
        alertOnBelowCost: draft.alertOnBelowCost,
        alertOnNegativeStock: draft.alertOnNegativeStock,
        negativeStockAlertCost: Number(draft.negativeStockAlertCost),
        alertOnShiftShortage: draft.alertOnShiftShortage,
        shiftShortageAlertThreshold: Number(draft.shiftShortageAlertThreshold),
        alertOnShiftCloseDigest: draft.alertOnShiftCloseDigest,
        alertOnVelocity: draft.alertOnVelocity,
        velocityMaxCancelsPerShift: Number(draft.velocityMaxCancelsPerShift),
        velocityMaxReturnsPerShift: Number(draft.velocityMaxReturnsPerShift),
        velocityMaxDiscountsPerShift: Number(draft.velocityMaxDiscountsPerShift),
        velocityMaxPriceEditsPerShift: Number(draft.velocityMaxPriceEditsPerShift),
      });
      toast.success(
        res.tamperAlertQueued
          ? 'تم حفظ الإعدادات وتوجيه تنبيه أمان لتوثيق تعديل قواعد الحماية.'
          : 'تم حفظ إعدادات رادار المالك بنجاح.',
      );
      onSaved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'تعذر حفظ الإعدادات');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '16px' }}>
      {/* Soft Alert Thresholds Card */}
      <div style={CARD_STYLE}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <SlidersIcon size={18} color="#170e5e" />
            <div>
              <h3 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700, color: '#0f172a' }}>
                حدود التنبيه الصامت على تليجرام (Soft Alerts)
              </h3>
              <p style={{ margin: '2px 0 0', fontSize: '0.78rem', color: '#64748b' }}>
                تمر الفاتورة بصمت على الكاشير دون أي إشعار له، ويصلك التنبيه فوراً مع توقيت الكاميرا.
              </p>
            </div>
          </div>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 700, fontSize: '0.82rem', color: '#170e5e', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => setDraft((prev) => ({ ...prev, enabled: e.target.checked }))}
              style={{ width: '17px', height: '17px', accentColor: '#170e5e' }}
            />
            <span>مفعّل</span>
          </label>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input type="checkbox" checked={draft.alertOnSaleCancel} onChange={(e) => setDraft((p) => ({ ...p, alertOnSaleCancel: e.target.checked }))} />
              <span>إلغاء فاتورة بيع (مع تمييز الإلغاء بعد إقفال الوردية)</span>
            </label>
            <span style={{ fontSize: '0.76rem', color: '#047857', fontWeight: 700 }}>فوري دائماً</span>
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input type="checkbox" checked={draft.alertOnBelowCost} onChange={(e) => setDraft((p) => ({ ...p, alertOnBelowCost: e.target.checked }))} />
              <span>البيع تحت التكلفة الفعلية (إنشاء أو تعديل فاتورة)</span>
            </label>
            <span style={{ fontSize: '0.76rem', color: '#b91c1c', fontWeight: 700 }}>حرج دائماً</span>
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input type="checkbox" checked={draft.alertOnManualDiscount} onChange={(e) => setDraft((p) => ({ ...p, alertOnManualDiscount: e.target.checked }))} />
              <span>خصم يدوي أو تعديل سعر وحدة أعلى من (%)</span>
            </label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
              <input inputMode="decimal"
                type="number"
                min={0}
                max={100}
                step={0.5}
                style={INPUT_STYLE}
                value={draft.manualDiscountAlertPct}
                onChange={(e) => setDraft((p) => ({ ...p, manualDiscountAlertPct: Number(e.target.value || 0) }))}
              />
              <span style={{ fontWeight: 700, fontSize: '0.8rem' }}>%</span>
            </div>
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input type="checkbox" checked={draft.alertOnReturn} onChange={(e) => setDraft((p) => ({ ...p, alertOnReturn: e.target.checked }))} />
              <span>مرتجع مبيعات أو صرف نقدي باستبدال فوق ({currencySymbol})</span>
            </label>
            <input inputMode="decimal"
              type="number"
              min={0}
              step={10}
              style={INPUT_STYLE}
              value={draft.returnAlertThreshold}
              onChange={(e) => setDraft((p) => ({ ...p, returnAlertThreshold: Number(e.target.value || 0) }))}
            />
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input type="checkbox" checked={draft.alertOnNegativeStock} onChange={(e) => setDraft((p) => ({ ...p, alertOnNegativeStock: e.target.checked }))} />
              <span>تسوية مخزون بالناقص أو تالف بتكلفة من ({currencySymbol})</span>
            </label>
            <input inputMode="decimal"
              type="number"
              min={0}
              step={10}
              style={INPUT_STYLE}
              value={draft.negativeStockAlertCost}
              onChange={(e) => setDraft((p) => ({ ...p, negativeStockAlertCost: Number(e.target.value || 0) }))}
            />
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input type="checkbox" checked={draft.alertOnShiftShortage} onChange={(e) => setDraft((p) => ({ ...p, alertOnShiftShortage: e.target.checked }))} />
              <span>عجز وردية كاشير (نقدي أو إجمالي) من ({currencySymbol})</span>
            </label>
            <input inputMode="decimal"
              type="number"
              min={0}
              step={5}
              style={INPUT_STYLE}
              value={draft.shiftShortageAlertThreshold}
              onChange={(e) => setDraft((p) => ({ ...p, shiftShortageAlertThreshold: Number(e.target.value || 0) }))}
            />
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input type="checkbox" checked={draft.alertOnShiftCloseDigest} onChange={(e) => setDraft((p) => ({ ...p, alertOnShiftCloseDigest: e.target.checked }))} />
              <span>إرسال ملخص إقفال الوردية التلقائي (Z-Report)</span>
            </label>
            <span style={{ fontSize: '0.76rem', color: '#170e5e', fontWeight: 700 }}>تلقائي</span>
          </div>
        </div>
      </div>

      {/* Velocity + Hard Blocking Caps Card */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div style={CARD_STYLE}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700, color: '#0f172a' }}>
                كشف التلاعب بالقطّاعي (التكرار داخل الوردية — Velocity)
              </h3>
              <p style={{ margin: '2px 0 0', fontSize: '0.78rem', color: '#64748b' }}>
                ينبّهك عند تكرار حركات صغيرة تحت الحد لنفس الكاشير داخل نفس الوردية.
              </p>
            </div>
            <input
              type="checkbox"
              checked={draft.alertOnVelocity}
              onChange={(e) => setDraft((p) => ({ ...p, alertOnVelocity: e.target.checked }))}
              style={{ width: '17px', height: '17px', accentColor: '#170e5e', cursor: 'pointer' }}
            />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div style={ROW_STYLE}>
              <span style={{ fontSize: '0.8rem', fontWeight: 600 }}>إلغاءات / وردية</span>
              <input inputMode="decimal" type="number" min={1} max={100} style={{ ...INPUT_STYLE, width: '72px' }} value={draft.velocityMaxCancelsPerShift} onChange={(e) => setDraft((p) => ({ ...p, velocityMaxCancelsPerShift: Number(e.target.value || 1) }))} />
            </div>
            <div style={ROW_STYLE}>
              <span style={{ fontSize: '0.8rem', fontWeight: 600 }}>مرتجعات / وردية</span>
              <input inputMode="decimal" type="number" min={1} max={100} style={{ ...INPUT_STYLE, width: '72px' }} value={draft.velocityMaxReturnsPerShift} onChange={(e) => setDraft((p) => ({ ...p, velocityMaxReturnsPerShift: Number(e.target.value || 1) }))} />
            </div>
            <div style={ROW_STYLE}>
              <span style={{ fontSize: '0.8rem', fontWeight: 600 }}>خصومات / وردية</span>
              <input inputMode="decimal" type="number" min={1} max={100} style={{ ...INPUT_STYLE, width: '72px' }} value={draft.velocityMaxDiscountsPerShift} onChange={(e) => setDraft((p) => ({ ...p, velocityMaxDiscountsPerShift: Number(e.target.value || 1) }))} />
            </div>
            <div style={ROW_STYLE}>
              <span style={{ fontSize: '0.8rem', fontWeight: 600 }}>تعديل سعر / وردية</span>
              <input inputMode="decimal" type="number" min={1} max={100} style={{ ...INPUT_STYLE, width: '72px' }} value={draft.velocityMaxPriceEditsPerShift} onChange={(e) => setDraft((p) => ({ ...p, velocityMaxPriceEditsPerShift: Number(e.target.value || 1) }))} />
            </div>
          </div>
        </div>

        <div style={CARD_STYLE}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px' }}>
            <LockIcon size={16} color="#170e5e" />
            <h3 style={{ margin: 0, fontSize: '0.94rem', fontWeight: 700, color: '#0f172a' }}>
              حدود المنع الحالية في الكاشير (Hard Blocking Caps)
            </h3>
          </div>
          <p style={{ margin: '0 0 10px', fontSize: '0.78rem', color: '#64748b' }}>
            هذه هي الحدود التي توقف الكاشير وتطلب رمز المدير (PIN). يمكنك توسعتها بأمان عبر «وضع المراقبة الصامتة» أو من الإعدادات العامة.
          </p>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '14px' }}>
            <div style={{ padding: '10px 12px', borderRadius: '10px', background: '#f8fafc', border: '1px solid #e2e8f0' }}>
              <div style={{ fontSize: '0.74rem', color: '#64748b' }}>سقف الخصم/السعر بدون PIN</div>
              <div style={{ fontSize: '1rem', fontWeight: 800, color: '#0f172a', marginTop: '2px' }}>
                {posBlockingGates.posMaxDiscountThresholdEnabled
                  ? `${posBlockingGates.posMaxDiscountThresholdValue}${posBlockingGates.posMaxDiscountThresholdType === 'fixed' ? ` ${currencySymbol}` : '%'}`
                  : 'غير مقيّد بسقف'}
              </div>
            </div>
            <div style={{ padding: '10px 12px', borderRadius: '10px', background: '#f8fafc', border: '1px solid #e2e8f0' }}>
              <div style={{ fontSize: '0.74rem', color: '#64748b' }}>حد المرتجع النقدي بدون PIN</div>
              <div style={{ fontSize: '1rem', fontWeight: 800, color: '#0f172a', marginTop: '2px' }}>
                {posBlockingGates.posLargeCashRefundThreshold} {currencySymbol}
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button type="button" variant="primary" disabled={saving} onClick={handleSave}>
              <span>{saving ? 'جاري الحفظ...' : 'حفظ إعدادات التنبيهات'}</span>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

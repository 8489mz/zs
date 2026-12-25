import { useEffect, useState } from 'react';
import { Button } from '@/shared/ui/button';
import { toast } from '@/shared/components/system-alert';
import { CalendarIcon, ClockIcon, LockIcon } from '@/shared/components/icons/AppIcons';
import { ownerAlertsApi, type OwnerAlertSettingsDto } from '@/features/settings/api/owner-alerts.api';

interface OwnerAlertsScheduleCardProps {
  settings: OwnerAlertSettingsDto;
  timeZone: string;
  onSaved: () => void;
}

const WEEKDAYS: Array<{ value: number; label: string }> = [
  { value: 6, label: 'السبت' },
  { value: 0, label: 'الأحد' },
  { value: 1, label: 'الاثنين' },
  { value: 2, label: 'الثلاثاء' },
  { value: 3, label: 'الأربعاء' },
  { value: 4, label: 'الخميس' },
  { value: 5, label: 'الجمعة' },
];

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

const TIME_INPUT_STYLE = {
  height: '32px',
  padding: '0 8px',
  borderRadius: '8px',
  border: '1px solid #cbd5e1',
  fontSize: '0.82rem',
  fontWeight: 700,
  background: '#ffffff',
};

const NUM_INPUT_STYLE = {
  width: '76px',
  height: '32px',
  padding: '0 8px',
  borderRadius: '8px',
  border: '1px solid #cbd5e1',
  textAlign: 'center' as const,
  fontSize: '0.82rem',
  fontWeight: 700,
  background: '#ffffff',
};

export function OwnerAlertsScheduleCard({ settings, timeZone, onSaved }: OwnerAlertsScheduleCardProps) {
  const [draft, setDraft] = useState<OwnerAlertSettingsDto>(settings);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  const toggleWorkDay = (day: number) => {
    setDraft((prev) => {
      const exists = prev.workingDays.includes(day);
      if (exists && prev.workingDays.length <= 1) return prev;
      const next = exists ? prev.workingDays.filter((d) => d !== day) : [...prev.workingDays, day].sort((a, b) => a - b);
      return { ...prev, workingDays: next };
    });
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await ownerAlertsApi.updateSettings({
        alertOnSaleEdit: draft.alertOnSaleEdit,
        shiftDigestVarianceOnly: draft.shiftDigestVarianceOnly,
        dailyDigestEnabled: draft.dailyDigestEnabled,
        dailyDigestTime: draft.dailyDigestTime,
        morningBriefEnabled: draft.morningBriefEnabled,
        morningBriefTime: draft.morningBriefTime,
        weeklyPulseEnabled: draft.weeklyPulseEnabled,
        weeklyPulseDay: Number(draft.weeklyPulseDay),
        weeklyPulseTime: draft.weeklyPulseTime,
        lateShiftOpenEnabled: draft.lateShiftOpenEnabled,
        expectedOpenTime: draft.expectedOpenTime,
        lateOpenGraceMinutes: Number(draft.lateOpenGraceMinutes),
        workingDays: draft.workingDays,
        workHoursEnd: draft.workHoursEnd,
        zeroSaleGapEnabled: draft.zeroSaleGapEnabled,
        zeroSaleGapMinutes: Number(draft.zeroSaleGapMinutes),
      });
      toast.success(
        res.tamperAlertQueued
          ? 'تم حفظ إعدادات الجدولة وتوجيه تنبيه أمان لتوثيق تعديل قواعد المراقبة.'
          : 'تم حفظ إعدادات التقارير المجدولة وتنبيهات التشغيل بنجاح.',
      );
      onSaved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'تعذر حفظ إعدادات الجدولة');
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
              التحكم في الإشعارات والتقارير المجدولة وتنبيهات التشغيل الذكية
            </h3>
            <p style={{ margin: '2px 0 0', fontSize: '0.78rem', color: '#64748b' }}>
              جميع المواعيد تعمل تلقائياً حسب المنطقة الزمنية المعتمدة للمنشأة ({timeZone}) ويمكن لكل مستلم تخصيص تفضيلاته من القائمة أو من تليجرام.
            </p>
          </div>
        </div>
        <Button type="button" variant="primary" disabled={saving} onClick={handleSave}>
          <span>{saving ? 'جاري الحفظ...' : 'حفظ إعدادات الجدولة'}</span>
        </Button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '14px' }}>
        {/* Left: Scheduled Reports */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.84rem', fontWeight: 700, color: '#1e293b' }}>
            <CalendarIcon size={15} color="#170e5e" />
            <span>التقارير المجدولة التلقائية</span>
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={draft.dailyDigestEnabled}
                onChange={(e) => setDraft((p) => ({ ...p, dailyDigestEnabled: e.target.checked }))}
              />
              <span>الملخص التنفيذي اليومي (المبيعات، التحصيل، الربح، أعلى الأصناف)</span>
            </label>
            <input
              type="time"
              aria-label="وقت الملخص التنفيذي اليومي"
              style={TIME_INPUT_STYLE}
              value={draft.dailyDigestTime}
              onChange={(e) => setDraft((p) => ({ ...p, dailyDigestTime: e.target.value || '23:30' }))}
            />
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={draft.morningBriefEnabled}
                onChange={(e) => setDraft((p) => ({ ...p, morningBriefEnabled: e.target.checked }))}
              />
              <span>موجز السيولة الصباحي (مستحقات الموردين، متأخرات الآجل، النواقص)</span>
            </label>
            <input
              type="time"
              aria-label="وقت موجز السيولة الصباحي"
              style={TIME_INPUT_STYLE}
              value={draft.morningBriefTime}
              onChange={(e) => setDraft((p) => ({ ...p, morningBriefTime: e.target.value || '09:30' }))}
            />
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={draft.weeklyPulseEnabled}
                onChange={(e) => setDraft((p) => ({ ...p, weeklyPulseEnabled: e.target.checked }))}
              />
              <span>نبض الأسبوع (مقارنة بالأسبوع السابق، أفضل يوم، أعلى كاشير)</span>
            </label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <select
                aria-label="يوم نبض الأسبوع"
                style={{ ...TIME_INPUT_STYLE, padding: '0 8px' }}
                value={draft.weeklyPulseDay}
                onChange={(e) => setDraft((p) => ({ ...p, weeklyPulseDay: Number(e.target.value) }))}
              >
                {WEEKDAYS.map((d) => (
                  <option key={d.value} value={d.value}>
                    {d.label}
                  </option>
                ))}
              </select>
              <input
                type="time"
                aria-label="وقت نبض الأسبوع"
                style={TIME_INPUT_STYLE}
                value={draft.weeklyPulseTime}
                onChange={(e) => setDraft((p) => ({ ...p, weeklyPulseTime: e.target.value || '22:00' }))}
              />
            </div>
          </div>

          <div style={{ padding: '10px 12px', borderRadius: '10px', border: '1px solid #cbd5e1', background: '#f8fafc', display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.78rem', color: '#334155' }}>
            <LockIcon size={15} color="#170e5e" />
            <span>
              <strong>تنبيه التخريب الصامت (Security Tamper):</strong> مقفول أمنياً ومفعّل دائماً ولا يمكن تعطيله من الويب أو تليجرام.
            </span>
          </div>
        </div>

        {/* Right: Smart Ops & Granular Filters */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.84rem', fontWeight: 700, color: '#1e293b' }}>
            <ClockIcon size={15} color="#170e5e" />
            <span>تنبيهات التشغيل الذكية وخيارات الفلترة</span>
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={draft.alertOnSaleEdit}
                onChange={(e) => setDraft((p) => ({ ...p, alertOnSaleEdit: e.target.checked }))}
              />
              <span>تنبيه عند تعديل فاتورة (تخفيض سعر أو خصم أو بيع تحت التكلفة)</span>
            </label>
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={draft.shiftDigestVarianceOnly}
                onChange={(e) => setDraft((p) => ({ ...p, shiftDigestVarianceOnly: e.target.checked }))}
              />
              <span>إرسال ملخص الوردية عند وجود فارق درج/فيزا فقط (تجاهل الورديات المطابقة)</span>
            </label>
          </div>

          <div style={{ ...ROW_STYLE, flexDirection: 'column', alignItems: 'stretch', gap: '8px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={draft.lateShiftOpenEnabled}
                  onChange={(e) => setDraft((p) => ({ ...p, lateShiftOpenEnabled: e.target.checked }))}
                />
                <span>تنبيه تأخر فتح الوردية في أيام العمل</span>
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '0.76rem', color: '#475569' }}>الفتح:</span>
                <input
                  type="time"
                  aria-label="موعد فتح الوردية المتوقع"
                  style={TIME_INPUT_STYLE}
                  value={draft.expectedOpenTime}
                  onChange={(e) => setDraft((p) => ({ ...p, expectedOpenTime: e.target.value || '09:00' }))}
                />
                <span style={{ fontSize: '0.76rem', color: '#475569' }}>مهلة (د):</span>
                <input inputMode="decimal"
                  type="number"
                  min={0}
                  max={240}
                  aria-label="مهلة تأخر فتح الوردية"
                  style={NUM_INPUT_STYLE}
                  value={draft.lateOpenGraceMinutes}
                  onChange={(e) => setDraft((p) => ({ ...p, lateOpenGraceMinutes: Number(e.target.value || 0) }))}
                />
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '0.74rem', color: '#64748b', fontWeight: 600 }}>أيام العمل:</span>
              {WEEKDAYS.map((day) => {
                const active = draft.workingDays.includes(day.value);
                return (
                  <button
                    key={day.value}
                    type="button"
                    onClick={() => toggleWorkDay(day.value)}
                    style={{
                      padding: '3px 9px',
                      borderRadius: '999px',
                      border: `1px solid ${active ? '#170e5e' : '#cbd5e1'}`,
                      background: active ? '#170e5e' : '#ffffff',
                      color: active ? '#ffffff' : '#475569',
                      fontSize: '0.74rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {day.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div style={ROW_STYLE}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={draft.zeroSaleGapEnabled}
                onChange={(e) => setDraft((p) => ({ ...p, zeroSaleGapEnabled: e.target.checked }))}
              />
              <span>تنبيه سكون الكاشير (مرور مدة بلا فواتير أثناء وردية مفتوحة)</span>
            </label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <input inputMode="decimal"
                type="number"
                min={15}
                max={720}
                step={15}
                aria-label="مدة سكون الكاشير بالدقائق"
                style={NUM_INPUT_STYLE}
                value={draft.zeroSaleGapMinutes}
                onChange={(e) => setDraft((p) => ({ ...p, zeroSaleGapMinutes: Number(e.target.value || 150) }))}
              />
              <span style={{ fontSize: '0.76rem', color: '#475569', fontWeight: 600 }}>دقيقة</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

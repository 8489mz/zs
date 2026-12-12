import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isDesktopOfflineApp } from '@/shared/system/runtime-environment';
import { Button } from '@/shared/ui/button';
import { EyeOffIcon, LockIcon, ShieldAlertIcon, ShieldCheckIcon } from '@/shared/components/icons/AppIcons';
import { ownerAlertsApi } from '@/features/settings/api/owner-alerts.api';
import { OwnerAlertsTelegramLinkCard } from './OwnerAlertsTelegramLinkCard';
import { OwnerAlertsThresholdsCard } from './OwnerAlertsThresholdsCard';
import { OwnerAlertsScheduleCard } from './OwnerAlertsScheduleCard';
import { OwnerAlertsStockCard } from './OwnerAlertsStockCard';
import { OwnerAlertsSilentPresetModal } from './OwnerAlertsSilentPresetModal';
import { OwnerAlertsLogCard } from './OwnerAlertsLogCard';

export function OwnerAlertsSection() {
  const isDesktop = isDesktopOfflineApp();
  const queryClient = useQueryClient();
  const [presetModalOpen, setPresetModalOpen] = useState(false);

  const overviewQuery = useQuery({
    queryKey: ['owner-alerts', 'overview'],
    queryFn: () => ownerAlertsApi.getOverview(),
    enabled: !isDesktop,
    staleTime: 15_000,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['owner-alerts', 'overview'] });
  };

  if (isDesktop) {
    return (
      <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '16px', padding: '28px', boxShadow: '0 1px 3px rgba(0,0,0,0.04)' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '14px' }}>
          <div style={{ width: '46px', height: '46px', borderRadius: '12px', background: '#eef2ff', color: '#170e5e', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <LockIcon size={22} />
          </div>
          <div style={{ flex: 1 }}>
            <h2 style={{ margin: '0 0 6px', fontSize: '1.05rem', fontWeight: 800, color: '#0f172a' }}>
              رادار المالك وكشف التلاعب اللحظي عبر تليجرام (ميزة سحابية حصرية)
            </h2>
            <p style={{ margin: '0 0 12px', fontSize: '0.84rem', color: '#475569', lineHeight: 1.7 }}>
              هذه الميزة تعمل حصرياً على نسخة <strong>Z-Systems Cloud SaaS</strong> لأنها تتطلب خادماً سحابياً متصلاً بالإنترنت لاستقبال Webhooks تليجرام وإرسال تنبيهات كشف التلاعب اللحظية وملخص إقفال الوردية (Z-Report) لهاتف المالك فورياً.
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px', padding: '14px', background: '#f8fafc', borderRadius: '10px', border: '1px solid #e2e8f0', fontSize: '0.8rem', color: '#334155' }}>
              <div>• تنبيهات صامتة فورية (إلغاء فاتورة، مرتجع، خصم، تعديل سعر، بيع تحت التكلفة، تسوية سالبة، عجز وردية)</div>
              <div>• كشف التلاعب بالقطّاعي (Velocity) داخل الوردية + توقيت الكاميرا (CCTV) بالثانية</div>
              <div>• ملخص إقفال الوردية التلقائي (Z-Report) وحماية ضد التلاعب بإعدادات التنبيهات</div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (overviewQuery.isLoading) {
    return (
      <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '14px', padding: '32px', textAlign: 'center', color: '#64748b' }}>
        جاري تحميل إعدادات رادار المالك...
      </div>
    );
  }

  if (overviewQuery.isError || !overviewQuery.data) {
    return (
      <div style={{ background: '#ffffff', border: '1px solid #fecaca', borderRadius: '14px', padding: '20px', color: '#991b1b', fontSize: '0.84rem' }}>
        تعذر تحميل بيانات رادار المالك. تأكد أن لديك صلاحية مدير المنشأة وأن الخدمة السحابية متاحة.
      </div>
    );
  }

  const data = overviewQuery.data;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* Top Status & Silent Monitoring Preset Header Card */}
      <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '14px', padding: '18px 20px', boxShadow: '0 1px 3px rgba(0,0,0,0.03)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '16px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div style={{ width: '42px', height: '42px', borderRadius: '12px', background: data.settings.enabled && data.activeRecipientsCount > 0 ? '#ecfdf5' : '#eef2ff', color: data.settings.enabled && data.activeRecipientsCount > 0 ? '#047857' : '#170e5e', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            {data.settings.enabled && data.activeRecipientsCount > 0 ? <ShieldCheckIcon size={22} /> : <ShieldAlertIcon size={22} />}
          </div>
          <div>
            <h2 style={{ margin: 0, fontSize: '1.02rem', fontWeight: 800, color: '#0f172a' }}>
              رادار المالك وكشف التلاعب اللحظي عبر تليجرام
            </h2>
            <p style={{ margin: '2px 0 0', fontSize: '0.8rem', color: '#64748b' }}>
              مراقبة صامتة 100% — لا يظهر أي إشعار للكاشير، وتصلك التنبيهات وملخص إقفال الوردية بتوقيت الكاميرا (CCTV).
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          {data.settings.silentMonitoringPresetActive && (
            <span style={{ padding: '4px 10px', borderRadius: '999px', background: '#ecfdf5', color: '#047857', fontSize: '0.76rem', fontWeight: 700 }}>
              وضع المراقبة الصامتة مفعّل
            </span>
          )}
          <Button
            type="button"
            variant="primary"
            disabled={data.activeRecipientsCount === 0}
            onClick={() => setPresetModalOpen(true)}
            title={data.activeRecipientsCount === 0 ? 'اربط حساب تليجرام أولاً لتفعيل وضع المراقبة الصامتة' : undefined}
          >
            <EyeOffIcon size={15} />
            <span>{data.settings.silentMonitoringPresetActive ? 'إدارة وضع المراقبة الصامتة' : 'تفعيل وضع المراقبة الصامتة'}</span>
          </Button>
        </div>
      </div>

      <OwnerAlertsTelegramLinkCard
        botConfigured={data.botConfigured}
        botUsername={data.botUsername}
        recipients={data.recipients}
        settings={data.settings}
        onChanged={refresh}
      />

      <OwnerAlertsThresholdsCard
        settings={data.settings}
        posBlockingGates={data.posBlockingGates}
        currencySymbol={data.currencySymbol}
        onSaved={refresh}
      />

      <OwnerAlertsScheduleCard
        settings={data.settings}
        timeZone={data.timeZone}
        onSaved={refresh}
      />

      <OwnerAlertsStockCard
        settings={data.settings}
        timeZone={data.timeZone}
        onSaved={refresh}
      />

      <OwnerAlertsLogCard
        deliveries={data.recentDeliveries}
        canSendTest={data.activeRecipientsCount > 0 && data.botConfigured}
        onRefresh={refresh}
      />

      <OwnerAlertsSilentPresetModal
        open={presetModalOpen}
        onClose={() => setPresetModalOpen(false)}
        currencySymbol={data.currencySymbol}
        onApplied={refresh}
      />
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery } from '@tanstack/react-query';
import { http } from '@/lib/http';
import { Button } from '@/shared/ui/button';
import { BellIcon, InfoIcon, LightbulbIcon, ShieldCheckIcon } from '@/shared/components/icons/AppIcons';

interface SystemMetrics {
  status: string;
  timestamp: string;
  uptimeSeconds: number;
  database: string;
  memory: { rssMb: number; heapTotalMb: number; heapUsedMb: number; externalMb: number };
  cpu: { userMicroseconds: number; systemMicroseconds: number };
  nodeVersion: string;
  environment: string;
}

const METRIC_CARD_STYLE = {
  background: '#ffffff',
  border: '1px solid #e2e8f0',
  borderRadius: '14px',
  padding: '16px 20px',
  boxShadow: '0 1px 3px rgba(0,0,0,0.03)',
} as const;

const ENV_CHIP_STYLE = {
  fontSize: '0.76rem',
  color: '#0f172a',
  background: '#f1f5f9',
  padding: '2px 6px',
  borderRadius: '5px',
} as const;

export function SettingsTelegramAlertsSection() {
  const { t, i18n } = useTranslation();
  const isEn = Boolean(i18n.language?.startsWith('en'));
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const clearTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
    };
  }, []);

  const { data: metrics } = useQuery({
    queryKey: ['system-health-metrics'],
    queryFn: () => http<SystemMetrics>('/api/health/metrics'),
    refetchInterval: 15000,
  });

  const testMutation = useMutation({
    mutationFn: () => http<{ ok: boolean; message: string }>('/api/health/telegram-test', { method: 'POST' }),
    onSuccess: (res) => {
      setTestResult(res);
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = window.setTimeout(() => setTestResult(null), 6000);
    },
    onError: (err: unknown) => {
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : isEn
            ? 'Failed to send test alert'
            : 'تعذر إرسال التنبيه الاختباري';
      setTestResult({ ok: false, message });
    },
  });

  const formatUptime = (seconds: number) => {
    const d = Math.floor(seconds / (3600 * 24));
    const h = Math.floor((seconds % (3600 * 24)) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (isEn) return `${d > 0 ? `${d}d ` : ''}${h}h ${m}m`;
    return `${d > 0 ? `${d} يوم و ` : ''}${h} ساعة و ${m} دقيقة`;
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', direction: isEn ? 'ltr' : 'rtl' }}>
      {/* 1. بطاقات رصد خادم الإنتاج والموارد الحية (Live APM Velocity Cards) */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '16px' }}>
        <div style={METRIC_CARD_STYLE}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <span style={{ fontSize: '0.82rem', color: '#64748b', fontWeight: 600 }}>
              {isEn
                ? 'Oracle VPS Server Status'
                : t('settings.workspace_sections.settings_telegram_alerts_section.s1', 'حالة سيرفر أوراكل VPS')}
            </span>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                padding: '2px 8px',
                fontSize: '0.72rem',
                borderRadius: '12px',
                background: '#ecfdf5',
                color: '#047857',
                fontWeight: 700,
              }}
            >
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#10b981' }} />
              Live &amp; Ready
            </span>
          </div>
          <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#0f172a' }}>
            {metrics?.database === 'up'
              ? isEn
                ? 'Database Connected'
                : t('settings.workspace_sections.settings_telegram_alerts_section.s2', 'قاعدة البيانات متصلة')
              : isEn
                ? 'Checking...'
                : t('settings.workspace_sections.settings_telegram_alerts_section.s3', 'جاري الفحص...')}
          </div>
          <div style={{ fontSize: '0.75rem', color: '#94a3b8', marginTop: '4px' }}>
            {isEn
              ? 'Continuous uptime:'
              : t('settings.workspace_sections.settings_telegram_alerts_section.s4', 'مدة التشغيل المتواصل:')}{' '}
            {metrics ? formatUptime(metrics.uptimeSeconds) : '...'}
          </div>
        </div>

        <div style={METRIC_CARD_STYLE}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <span style={{ fontSize: '0.82rem', color: '#64748b', fontWeight: 600 }}>
              {isEn
                ? 'RAM Memory Usage'
                : t('settings.workspace_sections.settings_telegram_alerts_section.s5', 'استهلاك ذاكرة الرام (RAM)')}
            </span>
            <span
              style={{
                padding: '2px 8px',
                fontSize: '0.72rem',
                borderRadius: '12px',
                background: '#eff6ff',
                color: '#1d4ed8',
                fontWeight: 700,
              }}
            >
              Node.js RSS
            </span>
          </div>
          <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#170e5e' }}>{metrics?.memory?.rssMb || 0} MB</div>
          <div style={{ fontSize: '0.75rem', color: '#94a3b8', marginTop: '4px' }}>
            {isEn
              ? 'Heap used:'
              : t('settings.workspace_sections.settings_telegram_alerts_section.s6', 'Heap المستخدم:')}{' '}
            {metrics?.memory?.heapUsedMb || 0}{' '}
            {isEn ? 'MB of' : t('settings.workspace_sections.settings_telegram_alerts_section.s7', 'MB من أصل')}{' '}
            {metrics?.memory?.heapTotalMb || 0} MB
          </div>
        </div>

        <div style={METRIC_CARD_STYLE}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <span style={{ fontSize: '0.82rem', color: '#64748b', fontWeight: 600 }}>
              {isEn
                ? 'Hosting Environment'
                : t('settings.workspace_sections.settings_telegram_alerts_section.s8', 'بيئة الاستضافة المعتمدة')}
            </span>
            <span
              style={{
                padding: '2px 8px',
                fontSize: '0.72rem',
                borderRadius: '12px',
                background: '#f8fafc',
                color: '#475569',
                fontWeight: 600,
              }}
            >
              Oracle VPS
            </span>
          </div>
          <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#0f172a' }}>
            {metrics?.environment || 'production'}
          </div>
          <div style={{ fontSize: '0.75rem', color: '#94a3b8', marginTop: '4px' }}>
            {isEn
              ? 'Runtime version:'
              : t('settings.workspace_sections.settings_telegram_alerts_section.s9', 'إصدار النواة:')}{' '}
            {metrics?.nodeVersion || 'v20+'}
          </div>
        </div>
      </div>

      {/* 2. بطاقة حالة تنبيهات تيليجرام المُدارة مركزياً عبر متغيرات بيئة الخادم */}
      <div
        style={{
          background: '#ffffff',
          borderRadius: '16px',
          border: '1px solid #e2e8f0',
          padding: '24px',
          boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
          display: 'flex',
          flexDirection: 'column',
          gap: '18px',
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            flexWrap: 'wrap',
            gap: '12px',
          }}
        >
          <div style={{ display: 'flex', gap: '14px', alignItems: 'center' }}>
            <div
              style={{
                width: '44px',
                height: '44px',
                borderRadius: '12px',
                background: '#f0f9ff',
                color: '#0284c7',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <BellIcon size={22} color="#0284c7" />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800, color: '#0f172a', lineHeight: 1.35 }}>
                {isEn
                  ? 'Telegram Incident Alerts'
                  : t(
                      'settings.workspace_sections.settings_telegram_alerts_section.s10',
                      'تنبيهات الأعطال الفورية عبر تيليجرام',
                    )}
                {!isEn ? (
                  <span
                    style={{
                      display: 'block',
                      fontSize: '0.78rem',
                      color: '#64748b',
                      fontWeight: 600,
                      direction: 'ltr',
                      textAlign: 'right',
                      marginTop: '2px',
                    }}
                  >
                    (Telegram Incident Alerts)
                  </span>
                ) : null}
              </h3>
              <p style={{ margin: '4px 0 0', fontSize: '0.82rem', color: '#64748b', lineHeight: 1.5 }}>
                {isEn
                  ? 'Receive real-time server incident notifications, database alerts, and CI/CD deployment summaries.'
                  : t(
                      'settings.workspace_sections.settings_telegram_alerts_section.s11',
                      'استقبال إشعارات فورية على هاتفك عند تعطل قاعدة البيانات أو سقوط السيرفر، مع تقارير النشر التلقائي للـ CI/CD.',
                    )}
              </p>
            </div>
          </div>

          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '5px 12px',
              borderRadius: '9999px',
              background: '#eef2ff',
              color: '#170e5e',
              border: '1px solid #c7d2fe',
              fontSize: '0.78rem',
              fontWeight: 700,
            }}
          >
            <ShieldCheckIcon size={15} color="#170e5e" />
            <span>{isEn ? 'Managed via Server Environment' : 'مُدارة مركزياً عبر بيئة السيرفر'}</span>
          </span>
        </div>

        <div
          style={{
            background: '#f8fafc',
            border: '1px solid #cbd5e1',
            borderRadius: '12px',
            padding: '16px 18px',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
            <InfoIcon size={18} color="#170e5e" style={{ flexShrink: 0, marginTop: '2px' }} />
            <div style={{ fontSize: '0.84rem', color: '#1e293b', lineHeight: 1.65 }}>
              <strong style={{ display: 'block', color: '#0f172a', marginBottom: '4px' }}>
                {isEn
                  ? 'Telegram bot credentials are configured exclusively on the server'
                  : 'إعدادات بوت تيليجرام مُدارة مركزياً من متغيرات بيئة السيرفر فقط'}
              </strong>
              <span>
                {isEn
                  ? 'For production security and strict separation from tenant messaging gateways, Telegram alerts are loaded from server environment files (/etc/zsystems/telegram.env and .env) and are read-only from the browser.'
                  : 'حفاظاً على أمان مفاتيح البوت وعزلها التام عن إعدادات القنوات الأخرى للمنشأة، يتم تحميل إعدادات تنبيهات تيليجرام في بيئة الإنتاج من ملفات متغيرات السيرفر (/etc/zsystems/telegram.env و .env) ولا يتم تعديلها من واجهة المتصفح.'}
              </span>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' }}>
            <div
              style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '10px 12px' }}
            >
              <div style={{ fontSize: '0.74rem', color: '#64748b', fontWeight: 600, marginBottom: '4px' }}>
                {isEn ? 'Environment Files' : 'ملفات متغيرات البيئة المعتمدة'}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', direction: 'ltr' }}>
                <code style={ENV_CHIP_STYLE}>/etc/zsystems/telegram.env</code>
                <code style={ENV_CHIP_STYLE}>.env</code>
              </div>
            </div>

            <div
              style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '10px 12px' }}
            >
              <div style={{ fontSize: '0.74rem', color: '#64748b', fontWeight: 600, marginBottom: '4px' }}>
                {isEn ? 'Required Variables' : 'المتغيرات المطلوبة على السيرفر'}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', direction: 'ltr' }}>
                <code style={ENV_CHIP_STYLE}>TELEGRAM_BOT_TOKEN</code>
                <code style={ENV_CHIP_STYLE}>TELEGRAM_CHAT_ID</code>
              </div>
            </div>
          </div>
        </div>

        {testResult ? (
          <div
            style={{
              padding: '12px 16px',
              borderRadius: '8px',
              fontSize: '0.85rem',
              fontWeight: 600,
              background: testResult.ok ? '#ecfdf5' : '#fef2f2',
              color: testResult.ok ? '#047857' : '#991b1b',
              border: `1px solid ${testResult.ok ? '#a7f3d0' : '#fecaca'}`,
            }}
          >
            {testResult.message}
          </div>
        ) : null}

        <div
          className="telegram-alerts-footer"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            borderTop: '1px solid #f1f5f9',
            paddingTop: '16px',
            flexWrap: 'wrap',
            gap: '14px',
          }}
        >
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '0.8rem',
              color: '#64748b',
              minWidth: 0,
            }}
          >
            <LightbulbIcon size={15} color="#64748b" style={{ flexShrink: 0 }} />
            <span style={{ lineHeight: 1.5 }}>
              {isEn
                ? 'Use the test button to verify that the active server environment variables can deliver Telegram alerts.'
                : 'يمكنك استخدام زر الاختبار للتأكد من فاعلية متغيرات البيئة المضبوطة على السيرفر وقدرة البوت على الإرسال.'}
            </span>
          </div>

          <div className="telegram-alerts-actions" style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
            <Button
              variant="secondary"
              onClick={() => testMutation.mutate()}
              disabled={testMutation.isPending}
              style={{
                background: '#170e5e',
                color: '#ffffff',
                border: 'none',
                padding: '9px 18px',
                borderRadius: '8px',
                fontWeight: 700,
              }}
            >
              {testMutation.isPending
                ? isEn
                  ? 'Sending...'
                  : t('settings.workspace_sections.settings_telegram_alerts_section.s20', 'جاري الإرسال...')
                : isEn
                  ? 'Send Test Alert'
                  : t('settings.workspace_sections.settings_telegram_alerts_section.s21', 'إرسال تنبيه اختباري')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

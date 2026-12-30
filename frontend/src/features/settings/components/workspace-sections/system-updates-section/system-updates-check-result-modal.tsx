import { Button } from '@/shared/ui/button';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { useTranslation } from 'react-i18next';
import type { CSSProperties } from 'react';

export interface UpdateCheckResultPayload {
  latestVersion?: string;
  patchUrl?: string;
  changelog?: string | null;
  cumulativeChangelog?: string | null;
  requiresPasscode?: boolean;
}

export interface UpdateCheckModalState {
  open: boolean;
  type: 'checking' | 'up-to-date' | 'error' | 'available';
  data?: UpdateCheckResultPayload;
}

export interface SystemUpdatesCheckResultModalProps {
  updateCheckResult: UpdateCheckModalState | null;
  setUpdateCheckResult: (value: UpdateCheckModalState | null) => void;
  t: ReturnType<typeof useTranslation>['t'];
  currentVersion: string;
  onlineUpdatePasscode: string;
  setOnlineUpdatePasscode: (value: string) => void;
  canApplyUpdates: boolean;
  handleApplyOnlineUpdate: (version: string, patchUrl: string, changelog?: string, passcode?: string) => Promise<void>;
}

const CENTERED_STATE_STYLE: CSSProperties = {
  minHeight: '190px',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  textAlign: 'center',
  padding: '10px 6px',
};

const ICON_TILE_BASE: CSSProperties = {
  width: '50px',
  height: '50px',
  borderRadius: '14px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  marginBottom: '14px',
};

const PRIMARY_BTN_STYLE: CSSProperties = {
  height: '38px',
  fontWeight: 700,
  borderRadius: '10px',
  background: '#170e5e',
  borderColor: '#170e5e',
};

export function SystemUpdatesCheckResultModal({
  updateCheckResult,
  setUpdateCheckResult,
  t,
  currentVersion,
  onlineUpdatePasscode,
  setOnlineUpdatePasscode,
  canApplyUpdates,
  handleApplyOnlineUpdate,
}: SystemUpdatesCheckResultModalProps) {
  if (!updateCheckResult || !updateCheckResult.open) {
    return null;
  }

  const requiresPasscode = updateCheckResult.data?.requiresPasscode !== false;

  const renderFooter = () => {
    if (updateCheckResult.type === 'checking') return null;
    if (updateCheckResult.type === 'up-to-date') {
      return (
        <Button variant="primary" onClick={() => setUpdateCheckResult(null)} style={{ ...PRIMARY_BTN_STYLE, minWidth: '124px' }}>
          {t('settings.workspace_sections.system_updates_section.s64', 'حسناً')}
        </Button>
      );
    }
    if (updateCheckResult.type === 'error') {
      return (
        <Button variant="secondary" onClick={() => setUpdateCheckResult(null)} style={{ minWidth: '110px', height: '38px', borderRadius: '10px', fontWeight: 700 }}>
          {t('settings.workspace_sections.system_updates_section.s67', 'إغلاق')}
        </Button>
      );
    }
    return (
      <>
        <Button variant="secondary" style={{ height: '40px', borderRadius: '10px', minWidth: '100px', fontWeight: 700 }} onClick={() => setUpdateCheckResult(null)}>
          {t('settings.workspace_sections.system_updates_section.s75', 'لاحقاً')}
        </Button>
        {canApplyUpdates && (
          <Button
            variant="primary"
            style={{ ...PRIMARY_BTN_STYLE, height: '40px', minWidth: '180px', fontWeight: 800 }}
            onClick={() => {
              if (updateCheckResult.data?.latestVersion && updateCheckResult.data?.patchUrl) {
                void handleApplyOnlineUpdate(
                  updateCheckResult.data.latestVersion,
                  updateCheckResult.data.patchUrl,
                  updateCheckResult.data.changelog ?? undefined,
                  requiresPasscode ? onlineUpdatePasscode : '',
                );
              }
            }}
          >
            {t('settings.workspace_sections.system_updates_section.s74', 'تطبيق الترقية الآن')}
          </Button>
        )}
      </>
    );
  };

  return (
    <StandardDialog
      open={true}
      onClose={() => setUpdateCheckResult(null)}
      width="min(520px, 95vw)"
      compact={true}
      ariaLabel={t('settings.workspace_sections.system_updates_section.s56', 'نتيجة فحص التحديثات')}
      title={t('settings.workspace_sections.system_updates_section.s57', 'مركز ترقية وتحديث المنظومة')}
      subtitle="Z-Systems Enterprise Release Manager"
      footerActions={renderFooter()}
    >
      {updateCheckResult.type === 'checking' && (
        <div style={CENTERED_STATE_STYLE}>
          <div style={{ width: '44px', height: '44px', border: '3px solid #e2e8f0', borderTopColor: '#170e5e', borderRadius: '50%', animation: 'spin 1s linear infinite', marginBottom: '14px' }} />
          <h4 style={{ margin: 0, fontSize: '15px', fontWeight: 800, color: '#0f172a' }}>
            {t('settings.workspace_sections.system_updates_section.s59', 'جارٍ الاتصال بخادم التحديثات المعتمد...')}
          </h4>
          <p style={{ margin: '6px 0 0', fontSize: '12.5px', color: '#64748b', lineHeight: 1.6 }}>
            {t('settings.workspace_sections.system_updates_section.s60', 'يتم فحص وجود ترقيات جديدة وسجلات تغييرات تراكمية.')}
          </p>
        </div>
      )}

      {updateCheckResult.type === 'up-to-date' && (
        <div style={CENTERED_STATE_STYLE}>
          <div style={{ ...ICON_TILE_BASE, background: '#ecfdf5', color: '#059669', border: '1px solid #a7f3d0' }}>
            <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="2.5">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          </div>
          <h4 style={{ margin: 0, fontSize: '15.5px', fontWeight: 800, color: '#0f172a' }}>
            {t('settings.workspace_sections.system_updates_section.s61', 'النظام يعمل على أحدث إصدار معتمد')}
          </h4>
          <p style={{ margin: '6px 0 14px', fontSize: '13px', color: '#64748b', lineHeight: 1.65 }}>
            {t('settings.workspace_sections.system_updates_section.s62', 'نظامك يعمل حالياً بالإصدار المستقر')}{' '}
            <strong style={{ color: '#0f172a', fontFamily: 'monospace' }}>v{currentVersion}</strong>
            {t('settings.workspace_sections.system_updates_section.s63', '، ولم تصدر أي تحديثات جديدة بعد.')}
          </p>
          <div style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', padding: '10px 14px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px', fontSize: '12px', color: '#475569', boxSizing: 'border-box' }}>
            <span>قناة التحديثات المعتمدة</span>
            <strong style={{ color: '#170e5e', fontFamily: 'monospace', direction: 'ltr' }}>8489mz/zsupdates</strong>
          </div>
        </div>
      )}

      {updateCheckResult.type === 'error' && (
        <div style={CENTERED_STATE_STYLE}>
          <div style={{ ...ICON_TILE_BASE, background: '#fef2f2', color: '#dc2626', border: '1px solid #fecaca' }}>
            <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </div>
          <h4 style={{ margin: 0, fontSize: '15.5px', fontWeight: 800, color: '#991b1b' }}>
            {t('settings.workspace_sections.system_updates_section.s65', 'تعذر الاتصال بخادم التحديثات')}
          </h4>
          <p style={{ margin: '6px 0 0', fontSize: '13px', color: '#64748b', lineHeight: 1.65 }}>
            {t('settings.workspace_sections.system_updates_section.s66', 'يرجى التحقق من اتصال الإنترنت، أو استخدام خاصية التحديث اليدوي من ملف ZIP.')}
          </p>
        </div>
      )}

      {updateCheckResult.type === 'available' && updateCheckResult.data && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px', background: '#f8fafc', borderRadius: '12px', border: '1px solid #e2e8f0' }}>
            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 600 }}>{t('settings.workspace_sections.system_updates_section.s68', 'الإصدار الحالي:')}</div>
              <div style={{ fontSize: '15px', fontWeight: 800, color: '#0f172a', marginTop: '2px', fontFamily: 'monospace' }}>v{currentVersion}</div>
            </div>
            <div style={{ width: '32px', height: '32px', borderRadius: '50%', background: '#eef2ff', color: '#170e5e', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.5">
                <polyline points="15 18 9 12 15 6" />
              </svg>
            </div>
            <div style={{ textAlign: 'left' }}>
              <div style={{ fontSize: '11.5px', color: '#059669', fontWeight: 700 }}>{t('settings.workspace_sections.system_updates_section.s69', 'الإصدار الجديد المتوفر:')}</div>
              <div style={{ fontSize: '15px', fontWeight: 800, color: '#059669', marginTop: '2px', fontFamily: 'monospace' }}>v{updateCheckResult.data.latestVersion}</div>
            </div>
          </div>

          {(updateCheckResult.data.cumulativeChangelog || updateCheckResult.data.changelog) && (
            <div>
              <div style={{ fontSize: '12.5px', fontWeight: 700, marginBottom: '6px', color: '#334155' }}>
                {t('settings.workspace_sections.system_updates_section.s70', 'سجل التغييرات والتحسينات المعتمدة:')}
              </div>
              <div className="thin-scrollbar" style={{ padding: '10px 14px', background: '#f8fafc', borderRadius: '10px', fontSize: '12px', whiteSpace: 'pre-wrap', maxHeight: '130px', overflowY: 'auto', border: '1px solid #e2e8f0', lineHeight: 1.6, color: '#334155' }}>
                {updateCheckResult.data.cumulativeChangelog || updateCheckResult.data.changelog}
              </div>
            </div>
          )}

          {requiresPasscode ? (
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                {t('settings.workspace_sections.system_updates_section.s71', 'كود تفعيل التحديث المعتمد:')}
              </label>
              <input
                type="password"
                autoComplete="new-password"
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                style={{ width: '100%', height: '40px', background: '#f8fafc', border: '1.5px solid #cbd5e1', borderRadius: '10px', color: '#0f172a', padding: '0 14px', fontSize: '14px', fontFamily: 'monospace', fontWeight: 700, direction: 'ltr', textAlign: 'center', outline: 'none', boxSizing: 'border-box' }}
                placeholder="ZS-UPD-XXXX-XXXX"
                value={onlineUpdatePasscode}
                onChange={(e) => setOnlineUpdatePasscode(e.target.value)}
              />
            </div>
          ) : (
            <div style={{ padding: '10px 14px', background: '#eef2ff', borderRadius: '10px', border: '1px solid #c7d2fe', fontSize: '12.5px', color: '#170e5e', fontWeight: 700 }}>
              تحديث مجاني لإصلاح الأعطال — لا يتطلب كود تفعيل، اضغط «تطبيق الترقية الآن» للبدء فوراً.
            </div>
          )}

          <div style={{ padding: '10px 12px', background: '#f0fdf4', borderRadius: '10px', border: '1px solid #bbf7d0', fontSize: '12px', color: '#166534', lineHeight: 1.5, display: 'flex', gap: '8px', alignItems: 'center' }}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#16a34a" strokeWidth="2.2" style={{ flexShrink: 0 }}>
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            </svg>
            <span>
              <strong>{t('settings.workspace_sections.system_updates_section.s72', 'إجراء الأمان')}</strong>
              {t('settings.workspace_sections.system_updates_section.s73', ': سيتم أخذ نسخة احتياطية آمنة لقاعدة البيانات والملفات تلقائياً قبل الترقية.')}
            </span>
          </div>

          {!canApplyUpdates && (
            <div style={{ fontSize: '12px', color: '#92400e' }}>
              {t('settings.workspace_sections.system_updates_section.s98', 'تطبيق الترقية متاح على نسخة الديسكتوب فقط.')}
            </div>
          )}
        </div>
      )}
    </StandardDialog>
  );
}

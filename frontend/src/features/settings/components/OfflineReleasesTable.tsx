import { useTranslation } from 'react-i18next';
import type { OfflineRelease } from '@/features/settings/api/settings.api';
import { Button } from '@/shared/ui/button';
import {
  CheckCircleIcon,
  CheckIcon,
  CopyIcon,
  EditIcon,
  EyeIcon,
  EyeOffIcon,
  LockIcon,
  ShieldCheckIcon,
} from '@/shared/components/icons/AppIcons';

interface OfflineReleasesTableProps {
  releases: OfflineRelease[];
  revealedIds: Record<number, boolean>;
  copiedId: number | null;
  isPromoting: boolean;
  isDeactivating: boolean;
  formatDate: (dateStr: string | null) => string;
  onToggleReveal: (id: number) => void;
  onCopyPasscode: (release: OfflineRelease) => void;
  onEditPasscode: (release: OfflineRelease) => void;
  onPromote: (id: number) => void;
  onDeactivate: (id: number) => void;
}

const iconButtonStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: '28px',
  height: '28px',
  borderRadius: '7px',
  border: '1px solid #cbd5e1',
  background: '#ffffff',
  color: '#334155',
  cursor: 'pointer',
};

export function OfflineReleasesTable({
  releases,
  revealedIds,
  copiedId,
  isPromoting,
  isDeactivating,
  formatDate,
  onToggleReveal,
  onCopyPasscode,
  onEditPasscode,
  onPromote,
  onDeactivate,
}: OfflineReleasesTableProps) {
  const { t } = useTranslation();

  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>{t('settings.offline_releases_page.s22', 'الإصدار')}</th>
            <th>{t('settings.offline_releases_page.s23', 'الحالة')}</th>
            <th>سياسة التفعيل</th>
            <th>كود التفعيل (Passcode)</th>
            <th>{t('settings.offline_releases_page.s24', 'ملاحظات الإصدار')}</th>
            <th>{t('settings.offline_releases_page.s26', 'الإنشاء / الاعتماد')}</th>
            <th>{t('settings.offline_releases_page.s28', 'إجراء')}</th>
          </tr>
        </thead>
        <tbody>
          {releases.map((release) => {
            const isRevealed = Boolean(revealedIds[release.id]);
            const isCopied = copiedId === release.id;
            return (
              <tr key={release.id} className={release.isActive ? 'table-row-selected' : undefined}>
                <td>
                  <span style={{ fontFamily: 'monospace', fontWeight: 700 }}>v{release.version}</span>
                </td>
                <td>
                  {release.isActive ? (
                    <span
                      className="status-badge status-posted"
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                    >
                      <CheckCircleIcon size={12} color="#16a34a" /> {t('settings.offline_releases_page.s29', 'مفعّل')}
                    </span>
                  ) : (
                    <span className="status-badge status-draft">مسودة</span>
                  )}
                </td>
                <td>
                  {release.requiresPasscode ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', alignItems: 'flex-start' }}>
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                          padding: '2px 8px',
                          borderRadius: '999px',
                          background: '#fffbeb',
                          border: '1px solid #fde68a',
                          color: '#92400e',
                          fontSize: '11.5px',
                          fontWeight: 700,
                          whiteSpace: 'nowrap',
                        }}
                      >
                        <LockIcon size={11} />
                        <span>يتطلب كود</span>
                      </span>
                      {release.hasPublishedHash && (
                        <span style={{ fontSize: '10.5px', color: '#475569', fontFamily: 'monospace' }}>
                          GitHub • {release.passcodeAlgo || 'scrypt-v1'}
                        </span>
                      )}
                    </div>
                  ) : (
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        padding: '2px 8px',
                        borderRadius: '999px',
                        background: '#ecfdf5',
                        border: '1px solid #a7f3d0',
                        color: '#065f46',
                        fontSize: '11.5px',
                        fontWeight: 700,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <ShieldCheckIcon size={11} />
                      <span>مجاني بدون كود</span>
                    </span>
                  )}
                </td>
                <td>
                  {!release.requiresPasscode ? (
                    <span className="muted small">لا يتطلب كود</span>
                  ) : release.passcode ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'nowrap' }}>
                      <code
                        dir="ltr"
                        style={{
                          padding: '3px 8px',
                          borderRadius: '6px',
                          background: '#f8fafc',
                          border: '1px solid #e2e8f0',
                          fontSize: '12px',
                          fontWeight: 700,
                          color: '#0f172a',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {isRevealed ? release.passcode : '••••-••••-••••-••••'}
                      </code>
                      <button
                        type="button"
                        onClick={() => onToggleReveal(release.id)}
                        title={isRevealed ? 'إخفاء الكود' : 'إظهار الكود'}
                        aria-label={isRevealed ? 'إخفاء الكود' : 'إظهار الكود'}
                        style={iconButtonStyle}
                      >
                        {isRevealed ? <EyeOffIcon size={14} /> : <EyeIcon size={14} />}
                      </button>
                      <button
                        type="button"
                        onClick={() => onCopyPasscode(release)}
                        title="نسخ الكود"
                        aria-label="نسخ الكود"
                        style={{
                          ...iconButtonStyle,
                          border: `1px solid ${isCopied ? '#10b981' : '#cbd5e1'}`,
                          background: isCopied ? '#ecfdf5' : '#ffffff',
                          color: isCopied ? '#059669' : '#170e5e',
                        }}
                      >
                        {isCopied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                      </button>
                      <button
                        type="button"
                        onClick={() => onEditPasscode(release)}
                        title="تعديل / التحقق من الكود"
                        aria-label="تعديل الكود"
                        style={{ ...iconButtonStyle, color: '#475569' }}
                      >
                        <EditIcon size={13} />
                      </button>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'nowrap' }}>
                      <span className="muted small" style={{ whiteSpace: 'nowrap' }}>
                        {release.hasPublishedHash ? 'محمي ببصمة GitHub (غير مخزّن)' : 'غير مخصص'}
                      </span>
                      <Button type="button" variant="secondary" onClick={() => onEditPasscode(release)}>
                        تعيين الكود
                      </Button>
                    </div>
                  )}
                </td>
                <td>
                  <span className="muted small" style={{ whiteSpace: 'pre-wrap', maxWidth: 200, display: 'block' }}>
                    {release.changelog || '—'}
                  </span>
                </td>
                <td>
                  <span className="muted small">
                    {formatDate(release.createdAt)}
                    {release.promotedBy ? (
                      <>
                        <br />
                        {release.promotedBy}
                      </>
                    ) : null}
                  </span>
                </td>
                <td>
                  <div className="actions" style={{ gap: 6, flexWrap: 'nowrap' }}>
                    {!release.isActive && (
                      <Button variant="primary" type="button" disabled={isPromoting} onClick={() => onPromote(release.id)}>
                        {t('settings.offline_releases_page.s30', 'اعتماد كنسخة مستقرة')}
                      </Button>
                    )}
                    {release.isActive && (
                      <Button
                        variant="secondary"
                        type="button"
                        disabled={isDeactivating}
                        onClick={() => onDeactivate(release.id)}
                      >
                        {t('settings.offline_releases_page.s31', 'إلغاء التفعيل')}
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

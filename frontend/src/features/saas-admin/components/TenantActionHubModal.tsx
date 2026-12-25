import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArchiveIcon,
  BanIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  CreditCardIcon,
  DownloadIcon,
  FileTextIcon,
  LinkIcon,
  LockIcon,
  PlayIcon,
  ReceiptIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SlidersIcon,
  TrashIcon,
  UploadIcon,
  XIcon,
} from '@/shared/components/icons/AppIcons';
import { DialogShell } from '@/shared/components/dialog-shell';
import { SaasTenantRow } from '../api/saas-admin.api';

export const TENANT_SUSPEND_REASONS = [
  { value: 'non_payment', label: 'عدم السداد' },
  { value: 'customer_request', label: 'طلب العميل' },
  { value: 'abuse', label: 'إساءة استخدام' },
  { value: 'other', label: 'سبب آخر' },
] as const;

interface TenantActionHubModalProps {
  tenant: SaasTenantRow;
  platformTenantId: string;
  currentTenantId: string;
  onClose: () => void;
  onImpersonate: (id: string, name: string) => void;
  onShowDetails: (id: string) => void;
  onShowSubscriptions: (row: SaasTenantRow) => void;
  onShareWelcome: (row: SaasTenantRow) => void;
  onUpgrade: (row: SaasTenantRow) => void;
  onUpdatePlan: (row: SaasTenantRow) => void;
  onRenew: (row: SaasTenantRow) => void;
  onRecordPayment: (row: SaasTenantRow) => void;
  onExtendTrial: (id: string) => void;
  onEditSlug: (row: SaasTenantRow) => void;
  onResetPassword: (row: SaasTenantRow) => void;
  onUnlockOwner: (id: string) => void;
  onSuspend: (id: string, reason?: string) => void;
  onExpire?: (id: string) => void;
  onDelete: (row: SaasTenantRow) => void;
  onArchive?: (row: SaasTenantRow) => void;
  onExportPackage?: (row: SaasTenantRow) => void;
  onSeedDemo?: (row: SaasTenantRow) => void;
  onWipeData?: (row: SaasTenantRow) => void;
  onImportPackage?: (row: SaasTenantRow) => void;
}

type HubTab = 'billing' | 'account';

function ActionCard({
  title,
  sub,
  icon,
  onClick,
  danger = false,
  warning = false,
  accent = false,
}: {
  title: string;
  sub: string;
  icon: ReactNode;
  onClick: () => void;
  danger?: boolean;
  warning?: boolean;
  accent?: boolean;
}) {
  return (
    <button
      type="button"
      className="saas-action-card-btn"
      onClick={onClick}
      style={{
        ...(accent ? { borderInlineStart: '3px solid #170e5e' } : null),
        ...(danger ? { borderColor: '#fecdd3', background: '#fff7f8' } : null),
      }}
    >
      <div
        className="saas-action-card-icon"
        style={
          danger
            ? { background: '#fff1f2', color: '#e11d48', border: '1px solid #ffe4e6' }
            : warning
              ? { background: '#fffbeb', color: '#b45309', border: '1px solid #fef3c7' }
              : { background: '#f8fafc', color: '#170e5e', border: '1px solid #e2e8f0' }
        }
      >
        {icon}
      </div>
      <div className="saas-action-card-info">
        <strong className="saas-action-card-title" style={danger ? { color: '#be123c' } : undefined}>
          {title}
        </strong>
        <span className="saas-action-card-sub">{sub}</span>
      </div>
    </button>
  );
}

const gridStyle = {
  display: 'grid',
  gridTemplateColumns: '1fr 1fr',
  gap: '10px',
  alignItems: 'start',
} as const;

export function TenantActionHubModal({
  tenant,
  platformTenantId: _platformTenantId,
  currentTenantId: _currentTenantId,
  onClose,
  onImpersonate: _onImpersonate,
  onShowDetails,
  onShowSubscriptions,
  onShareWelcome,
  onUpgrade,
  onUpdatePlan,
  onRenew,
  onRecordPayment,
  onExtendTrial,
  onEditSlug,
  onResetPassword,
  onUnlockOwner,
  onSuspend,
  onExpire,
  onDelete,
  onArchive,
  onExportPackage,
  onSeedDemo,
  onWipeData,
  onImportPackage,
}: TenantActionHubModalProps) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<HubTab>('billing');
  const [dangerOpen, setDangerOpen] = useState(false);
  const [suspendReason, setSuspendReason] = useState<string>(TENANT_SUSPEND_REASONS[0].value);

  const isTrial = tenant.status === 'trial';
  const isActive = tenant.status === 'active';
  const isSuspendedOrExpired = tenant.status === 'suspended' || tenant.status === 'expired';
  const isPlatform = Boolean(tenant.isPlatform) || tenant.slug === 'zs';
  const run = (action: () => void) => () => {
    onClose();
    action();
  };

  const tabs: Array<{ key: HubTab; label: string }> = [
    { key: 'billing', label: t('saas_admin.tenant_action_hub_modal.tab_billing', 'الاشتراك والفوترة') },
    { key: 'account', label: t('saas_admin.tenant_action_hub_modal.tab_account', 'الحساب والدعم') },
  ];

  return (
    <DialogShell
      open={true}
      onClose={onClose}
      width="min(880px, 95vw)"
      ariaLabel={t('saas_admin.tenant_action_hub_modal.s0', 'مركز إجراءات المشترك')}
    >
      <div
        className="dialog-card"
        dir="rtl"
        style={{ display: 'flex', flexDirection: 'column', gap: '14px', maxHeight: '88vh', overflowY: 'auto' }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            borderBottom: '1px solid #e2e8f0',
            paddingBottom: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <div
              style={{
                width: '42px',
                height: '42px',
                borderRadius: '10px',
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#170e5e',
                fontWeight: 800,
                fontSize: '16px',
                flexShrink: 0,
              }}
            >
              {tenant.slug === 'zs' ? (
                <ShieldCheckIcon size={20} />
              ) : (
                (tenant.businessName || tenant.slug).charAt(0).toUpperCase()
              )}
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <h3 style={{ margin: 0, fontSize: '17px', fontWeight: 800, color: '#0f172a' }}>
                  {tenant.businessName || tenant.slug}
                </h3>
                <span
                  className={`tenant-status-pill ${tenant.status}`}
                  style={{ fontSize: '11px', padding: '1px 8px' }}
                >
                  {tenant.status === 'active'
                    ? t('saas_admin.tenant_action_hub_modal.s1', 'مفعلة')
                    : tenant.status === 'trial'
                      ? t('saas_admin.tenant_action_hub_modal.s2', 'تجريبية')
                      : tenant.status === 'expired'
                        ? t('saas_admin.tenant_action_hub_modal.s3', 'منتهية')
                        : t('saas_admin.tenant_action_hub_modal.s4', 'موقوفة')}
                </span>
              </div>
              <div
                style={{
                  margin: '4px 0 0',
                  fontSize: '12px',
                  color: '#64748b',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap',
                }}
              >
                <span>
                  {t('saas_admin.tenant_action_hub_modal.s5', 'المعرف:')}{' '}
                  <strong style={{ color: '#0f172a' }}>{tenant.slug}</strong>
                </span>
                <span>•</span>
                <span>
                  {t('saas_admin.tenant_action_hub_modal.s6', 'المالك:')}{' '}
                  <strong style={{ color: '#0f172a' }}>{tenant.ownerName}</strong> ({tenant.ownerPhone || '-'})
                </span>
                {tenant.ownerUsername && (
                  <>
                    <span>•</span>
                    <span
                      style={{
                        background: '#f8fafc',
                        border: '1px solid #e2e8f0',
                        padding: '1px 7px',
                        borderRadius: '5px',
                        color: '#170e5e',
                        fontWeight: 700,
                      }}
                    >
                      {t('saas_admin.tenant_action_hub_modal.s7', 'اسم الدخول:')}{' '}
                      <code style={{ fontFamily: 'monospace' }}>{tenant.ownerUsername}</code>
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="dialog-shell-close-btn"
            onClick={onClose}
            title={t('saas_admin.tenant_action_hub_modal.s8', 'إغلاق')}
          >
            <XIcon size={15} />
          </button>
        </div>

        {/* Tabs: uniform fontWeight, no transition (zero tab-flicker standard) */}
        <div
          role="tablist"
          aria-label={t('saas_admin.tenant_action_hub_modal.tabs_label', 'أقسام إجراءات المشترك')}
          style={{ display: 'flex', gap: '8px' }}
        >
          {tabs.map((item) => {
            const selected = tab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                id={`tenant-hub-tab-${item.key}`}
                aria-selected={selected}
                aria-controls={`tenant-hub-panel-${item.key}`}
                onClick={() => setTab(item.key)}
                style={{
                  flex: 1,
                  height: '36px',
                  borderRadius: '8px',
                  border: `1px solid ${selected ? '#170e5e' : '#e2e8f0'}`,
                  background: selected ? '#170e5e' : '#f8fafc',
                  color: selected ? '#ffffff' : '#334155',
                  fontSize: '13px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  boxSizing: 'border-box',
                }}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {/* Fixed-height panel so switching tabs never balloons/collapses the dialog */}
        <div
          role="tabpanel"
          id={`tenant-hub-panel-${tab}`}
          aria-labelledby={`tenant-hub-tab-${tab}`}
          style={{ minHeight: '252px', boxSizing: 'border-box' }}
        >
          {tab === 'billing' ? (
            <div style={gridStyle}>
              {/* Merged subscription/plan entry: plan+activity+extend+pay live in
                  UpdateTenantPlanModal for live/trial tenants; an expired or
                  suspended tenant goes straight to renewal instead. */}
              <ActionCard
                accent
                icon={<SlidersIcon size={16} />}
                title={t('saas_admin.tenant_action_hub_modal.manage_subscription_title', 'إدارة الاشتراك والباقة')}
                sub={
                  isSuspendedOrExpired
                    ? t(
                        'saas_admin.tenant_action_hub_modal.manage_subscription_renew_sub',
                        'تجديد الاشتراك وإعادة تفعيل النسخة مع تسجيل الدفعة',
                      )
                    : t(
                        'saas_admin.tenant_action_hub_modal.manage_subscription_sub',
                        'الباقة والنشاط والترقية وتمديد فترة الاشتراك من مكان واحد',
                      )
                }
                onClick={run(() => (isSuspendedOrExpired ? onRenew(tenant) : onUpdatePlan(tenant)))}
              />
              <ActionCard
                icon={<ReceiptIcon size={16} />}
                title={t('saas_admin.tenant_action_hub_modal.s12', 'سجل الاشتراكات والإيصالات')}
                sub={t('saas_admin.tenant_action_hub_modal.s13', 'فواتير العميل السابقة وطباعة إيصال سداد')}
                onClick={run(() => onShowSubscriptions(tenant))}
              />
              <ActionCard
                icon={<CreditCardIcon size={16} />}
                title={t('saas_admin.tenant_action_hub_modal.s18', 'تسجيل دفعة مالية')}
                sub={t('saas_admin.tenant_action_hub_modal.s19', 'سداد نقدي، تحويل بنكي أو محفظة إلكترونية')}
                onClick={run(() => onRecordPayment(tenant))}
              />
              {isTrial && (
                <ActionCard
                  icon={<ClockIcon size={16} />}
                  title={t('saas_admin.tenant_action_hub_modal.s29', 'تمديد التجربة (+7 أيام)')}
                  sub={t('saas_admin.tenant_action_hub_modal.s30', 'إضافة أسبوع تجريبي مجاني للعميل')}
                  onClick={run(() => onExtendTrial(tenant.id))}
                />
              )}
            </div>
          ) : (
            <div style={gridStyle}>
              <ActionCard
                icon={<FileTextIcon size={16} />}
                title={t('saas_admin.tenant_action_hub_modal.s23', 'سجل النشاط والتفاصيل')}
                sub={t('saas_admin.tenant_action_hub_modal.s24', 'استعراض سجل الأحداث والعمليات للنسخة')}
                onClick={run(() => onShowDetails(tenant.id))}
              />
              {onExportPackage && (
                <ActionCard
                  icon={<DownloadIcon size={16} />}
                  title={t('saas_admin.tenant_action_hub_modal.export_package_title', 'تصدير نسخة احتياطية (.zsbak)')}
                  sub={t(
                    'saas_admin.tenant_action_hub_modal.export_package_sub',
                    'تنزيل حزمة بيانات النسخة كاملة للاحتفاظ بها أو نقلها',
                  )}
                  onClick={run(() => onExportPackage(tenant))}
                />
              )}
              {/* Reset password and WhatsApp share stay adjacent: reset first,
                  then immediately share the new credentials with the owner. */}
              <ActionCard
                icon={<LockIcon size={16} />}
                title={t('saas_admin.tenant_action_hub_modal.s27', 'إعادة تعيين كلمة المرور')}
                sub={`${t('saas_admin.tenant_action_hub_modal.s28', 'توليد كلمة سر جديدة للحساب')}${tenant.ownerUsername ? ` (${tenant.ownerUsername})` : ''}`}
                onClick={run(() => onResetPassword(tenant))}
              />
              <ActionCard
                icon={
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="#16a34a" aria-hidden="true">
                    <path d="M.057 24l1.687-6.163c-1.041-1.804-1.588-3.849-1.587-5.946.003-6.556 5.338-11.891 11.893-11.891 3.181.001 6.167 1.24 8.413 3.488 2.245 2.248 3.481 5.236 3.48 8.414-.003 6.557-5.338 11.892-11.893 11.892-1.99-.001-3.951-.5-5.688-1.448l-6.305 1.654zm6.597-3.807c1.676.995 3.276 1.591 5.392 1.592 5.448 0 9.886-4.434 9.889-9.885.002-5.462-4.415-9.89-9.881-9.892-5.452 0-9.887 4.434-9.889 9.884-.001 2.225.651 3.891 1.746 5.634l-.999 3.648 3.742-.981zm11.387-5.464c-.074-.124-.272-.198-.57-.347-.297-.149-1.758-.868-2.031-.967-.272-.099-.47-.149-.669.149-.198.297-.768.967-.941 1.165-.173.198-.347.223-.644.074-.297-.149-1.255-.462-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.297-.347.446-.521.151-.172.2-.296.3-.495.099-.198.05-.372-.025-.521-.075-.148-.669-1.611-.916-2.206-.242-.579-.487-.501-.669-.51l-.57-.01c-.198 0-.52.074-.792.372s-1.04 1.016-1.04 2.479 1.065 2.876 1.213 3.074c.149.198 2.095 3.2 5.076 4.487.709.306 1.263.489 1.694.626.712.226 1.36.194 1.872.118.571-.085 1.758-.719 2.006-1.413.248-.695.248-1.29.173-1.414z" />
                  </svg>
                }
                title={t('saas_admin.tenant_action_hub_modal.s20', 'مشاركة الدخول عبر واتساب')}
                sub={t('saas_admin.tenant_action_hub_modal.s21', 'إرسال رسالة ترحيبية وبيانات الدخول للعميل')}
                onClick={run(() => onShareWelcome(tenant))}
              />
              {tenant.ownerLocked && (
                <ActionCard
                  warning
                  icon={<LockIcon size={16} />}
                  title={t('saas_admin.tenant_action_hub_modal.s31', 'فك قفل حساب المالك')}
                  sub={`${t('saas_admin.tenant_action_hub_modal.s32', 'إلغاء الحظر الأمني للمستخدم')}${tenant.ownerUsername ? ` (${tenant.ownerUsername})` : ''}`}
                  onClick={run(() => onUnlockOwner(tenant.id))}
                />
              )}
              {isActive || isTrial ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <ActionCard
                    warning
                    icon={<BanIcon size={16} />}
                    title={t('saas_admin.tenant_action_hub_modal.s33', 'إيقاف النسخة مؤقتاً')}
                    sub={t('saas_admin.tenant_action_hub_modal.s34', 'تعطيل دخول المستخدمين حتى إعادة التفعيل')}
                    onClick={run(() => onSuspend(tenant.id, suspendReason))}
                  />
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      fontSize: '12px',
                      fontWeight: 600,
                      color: '#475569',
                    }}
                  >
                    {t('saas_admin.tenant_action_hub_modal.suspend_reason_label', 'سبب الإيقاف:')}
                    <select
                      aria-label={t('saas_admin.tenant_action_hub_modal.suspend_reason_label', 'سبب الإيقاف:')}
                      value={suspendReason}
                      onChange={(e) => setSuspendReason(e.target.value)}
                      style={{
                        flex: 1,
                        height: '32px',
                        borderRadius: '7px',
                        border: '1px solid #cbd5e1',
                        padding: '0 8px',
                        paddingInlineEnd: '36px',
                        fontSize: '12.5px',
                        background: '#ffffff',
                        color: '#0f172a',
                        boxSizing: 'border-box',
                      }}
                    >
                      {TENANT_SUSPEND_REASONS.map((reason) => (
                        <option key={reason.value} value={reason.value}>
                          {reason.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              ) : (
                <ActionCard
                  icon={<PlayIcon size={16} />}
                  title={t('saas_admin.tenant_action_hub_modal.reactivate_title', 'إعادة تفعيل النسخة')}
                  sub={t(
                    'saas_admin.tenant_action_hub_modal.reactivate_sub',
                    'تفعيل النسخة الموقوفة أو المنتهية من جديد مع اختيار الباقة والمدة',
                  )}
                  onClick={run(() => onUpgrade(tenant))}
                />
              )}
            </div>
          )}
        </div>

        {/* Danger zone: collapsed accordion, closed by default */}
        <div style={{ border: '1px solid #fecdd3', borderRadius: '10px', background: '#fff7f8', overflow: 'hidden' }}>
          <button
            type="button"
            aria-expanded={dangerOpen}
            aria-controls="tenant-hub-danger-panel"
            onClick={() => setDangerOpen((open) => !open)}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              padding: '12px 14px',
              background: 'transparent',
              border: 'none',
              cursor: 'pointer',
              textAlign: 'right',
              boxSizing: 'border-box',
            }}
          >
            <span>
              <strong style={{ color: '#991b1b', fontSize: '13px', display: 'block' }}>
                {t('saas_admin.tenant_action_hub_modal.danger_title', 'منطقة الخطر')}
              </strong>
              <span style={{ color: '#9f1239', fontSize: '11.5px' }}>
                {t(
                  'saas_admin.tenant_action_hub_modal.danger_sub',
                  'إجراءات حساسة لا رجعة فيها بسهولة: بيانات تجريبية، استيراد، تغيير المعرف، تصفير، أرشفة',
                )}
              </span>
            </span>
            <span style={{ color: '#be123c', display: 'flex', flexShrink: 0 }}>
              {dangerOpen ? <ChevronUpIcon size={18} /> : <ChevronDownIcon size={18} />}
            </span>
          </button>

          {dangerOpen && (
            <div id="tenant-hub-danger-panel" style={{ ...gridStyle, padding: '0 14px 14px' }}>
              {isTrial && onSeedDemo && (
                <ActionCard
                  danger
                  icon={<RefreshCwIcon size={16} />}
                  title={t('saas_admin.tenant_action_hub_modal.s38', 'سكب بيانات تجريبية')}
                  sub={t('saas_admin.tenant_action_hub_modal.s39', 'توليد أصناف ومبيعات تجريبية حسب نشاط المشترك')}
                  onClick={run(() => onSeedDemo(tenant))}
                />
              )}
              {!isPlatform && onImportPackage && (
                <ActionCard
                  danger
                  icon={<UploadIcon size={16} />}
                  title={t('saas_admin.tenant_action_hub_modal.import_package_title', 'استيراد حزمة بيانات (.zsbak)')}
                  sub={t(
                    'saas_admin.tenant_action_hub_modal.import_package_sub',
                    'استبدال بيانات هذه المنشأة من الديسكتوب أو نسخة أخرى مع فحص 0 انحرافات',
                  )}
                  onClick={run(() => onImportPackage(tenant))}
                />
              )}
              <ActionCard
                danger
                icon={<LinkIcon size={16} />}
                title={t('saas_admin.tenant_action_hub_modal.s25', 'تعديل معرّف النسخة (Slug)')}
                sub={`${t('saas_admin.tenant_action_hub_modal.s26', 'تغيير الرابط الفريد الحالي: (')}${tenant.slug}) — ${t('saas_admin.tenant_action_hub_modal.slug_breaks_links', 'الروابط القديمة ستنكسر')}`}
                onClick={run(() => onEditSlug(tenant))}
              />
              {(isActive || isTrial) && onExpire && (
                <ActionCard
                  danger
                  icon={<ClockIcon size={16} />}
                  title={t('saas_admin.tenant_action_hub_modal.s35', 'إنهاء الصلاحية')}
                  sub={t('saas_admin.tenant_action_hub_modal.s36', 'وسم النسخة كمنتهية الصلاحية')}
                  onClick={run(() => onExpire(tenant.id))}
                />
              )}
              {onWipeData && (
                <ActionCard
                  danger
                  icon={<TrashIcon size={16} />}
                  title={t('saas_admin.tenant_action_hub_modal.s40', 'تصفير قاعدة البيانات (Factory Reset)')}
                  sub={t('saas_admin.tenant_action_hub_modal.s41', 'إعادة النسخة بيضاء 0% لبدء العمل الفعلي للعميل')}
                  onClick={run(() => onWipeData(tenant))}
                />
              )}
              {tenant.archived ? (
                <ActionCard
                  danger
                  icon={<TrashIcon size={16} />}
                  title={t('saas_admin.tenant_action_hub_modal.purge_title', 'حذف نهائي')}
                  sub={t(
                    'saas_admin.tenant_action_hub_modal.purge_sub',
                    'النسخة مؤرشفة: حذفها وكل بياناتها نهائياً الآن بتأكيد قوي، بلا استرجاع',
                  )}
                  onClick={run(() => (onArchive ?? onDelete)(tenant))}
                />
              ) : (
                <ActionCard
                  danger
                  icon={<ArchiveIcon size={16} />}
                  title={t('saas_admin.tenant_action_hub_modal.archive_title', 'أرشفة النسخة')}
                  sub={t(
                    'saas_admin.tenant_action_hub_modal.archive_sub',
                    'تعطيل النسخة فوراً والاحتفاظ ببياناتها 30 يوماً قبل الحذف النهائي',
                  )}
                  onClick={run(() => (onArchive ?? onDelete)(tenant))}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </DialogShell>
  );
}

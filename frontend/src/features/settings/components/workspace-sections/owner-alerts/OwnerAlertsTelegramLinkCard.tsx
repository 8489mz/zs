import { useEffect, useMemo, useState } from 'react';
import { buildQrSvg } from '@/lib/qrcode';
import { Button } from '@/shared/ui/button';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { systemConfirm, toast } from '@/shared/components/system-alert';
import {
  CopyIcon,
  LinkIcon,
  PlusCircleIcon,
  QrCodeIcon,
  ShieldCheckIcon,
  SlidersIcon,
  Trash2Icon,
} from '@/shared/components/icons/AppIcons';
import {
  ownerAlertsApi,
  type OwnerAlertLinkTokenResponse,
  type OwnerAlertRecipientDto,
  type OwnerAlertRecipientRole,
  type OwnerAlertSettingsDto,
} from '@/features/settings/api/owner-alerts.api';
import { OwnerAlertsRecipientPrefsModal } from './OwnerAlertsRecipientPrefsModal';

interface OwnerAlertsTelegramLinkCardProps {
  botConfigured: boolean;
  botUsername: string;
  recipients: OwnerAlertRecipientDto[];
  settings: OwnerAlertSettingsDto;
  onChanged: () => void;
}

const ROLE_OPTIONS: Array<{ value: OwnerAlertRecipientRole; label: string; desc: string }> = [
  { value: 'owner', label: 'المالك (كامل الصلاحيات)', desc: 'كامل التقارير المالية والرقابية وكشف التلاعب والمخزون' },
  { value: 'warehouse_keeper', label: 'أمين مخزن (كشف التحميل فقط)', desc: 'كشف التحميل الداخلي فقط — محجوب عنه المبيعات والأسعار والموردون' },
  { value: 'purchasing_officer', label: 'مسؤول مشتريات (النواقص والطلبات)', desc: 'طلبات الشراء والنواقص الوشيكة فقط — محجوب عنه المبيعات والخزنة' },
];

const CARD_STYLE = {
  background: '#ffffff',
  border: '1px solid #e2e8f0',
  borderRadius: '14px',
  padding: '20px',
  boxShadow: '0 1px 3px rgba(0,0,0,0.03)',
} as const;

export function OwnerAlertsTelegramLinkCard({
  botConfigured,
  botUsername,
  recipients,
  settings,
  onChanged,
}: OwnerAlertsTelegramLinkCardProps) {
  const [modalOpen, setModalOpen] = useState(false);
  const [prefsTarget, setPrefsTarget] = useState<OwnerAlertRecipientDto | null>(null);
  const [label, setLabel] = useState('هاتف المالك');
  const [recipientRole, setRecipientRole] = useState<OwnerAlertRecipientRole>('owner');
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<number | null>(null);
  const [updatingRoleId, setUpdatingRoleId] = useState<number | null>(null);
  const [linkData, setLinkData] = useState<OwnerAlertLinkTokenResponse | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);

  const qrSvg = useMemo(() => {
    if (!linkData?.deepLinkUrl) return '';
    return buildQrSvg(linkData.deepLinkUrl, { size: 196, quietZone: 2, color: '#170e5e', bgColor: '#ffffff' });
  }, [linkData?.deepLinkUrl]);

  useEffect(() => {
    if (!modalOpen || !linkData?.expiresAt) return;
    const updateTick = () => {
      const rem = Math.max(0, Math.floor((new Date(linkData.expiresAt).getTime() - Date.now()) / 1000));
      setSecondsLeft(rem);
    };
    updateTick();
    const timer = window.setInterval(updateTick, 1000);
    const poll = window.setInterval(() => onChanged(), 4000);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(poll);
    };
  }, [modalOpen, linkData?.expiresAt, onChanged]);

  const handleRoleSelectInModal = (nextRole: OwnerAlertRecipientRole) => {
    setRecipientRole(nextRole);
    if (!label.trim() || label === 'هاتف المالك' || label === 'أمين المخزن' || label === 'مسؤول المشتريات') {
      setLabel(
        nextRole === 'warehouse_keeper'
          ? 'أمين المخزن'
          : nextRole === 'purchasing_officer'
            ? 'مسؤول المشتريات'
            : 'هاتف المالك',
      );
    }
  };

  const handleGenerate = async () => {
    setCreating(true);
    try {
      const res = await ownerAlertsApi.createLinkToken(label.trim() || 'هاتف المالك', recipientRole);
      setLinkData(res);
      setSecondsLeft(res.ttlSeconds);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'تعذر إنشاء رابط الربط');
    } finally {
      setCreating(false);
    }
  };

  const handleChangeRecipientRole = async (recipient: OwnerAlertRecipientDto, nextRole: OwnerAlertRecipientRole) => {
    setUpdatingRoleId(recipient.id);
    try {
      const res = await ownerAlertsApi.updateRecipientRole(recipient.id, nextRole);
      toast.success(
        res.tamperAlertQueued
          ? 'تم تحديث دور المستلم وتوجيه تنبيه أمان للمالك.'
          : 'تم تحديث دور المستلم وصلاحياته على البوت بنجاح.',
      );
      onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'تعذر تحديث دور المستلم');
    } finally {
      setUpdatingRoleId(null);
    }
  };

  const handleCopy = async () => {
    if (!linkData?.deepLinkUrl) return;
    try {
      await navigator.clipboard.writeText(linkData.deepLinkUrl);
      toast.success('تم نسخ رابط الربط المباشر');
    } catch {
      toast.error('تعذر النسخ التلقائي');
    }
  };

  const handleRevoke = async (recipient: OwnerAlertRecipientDto) => {
    const confirmed = await systemConfirm({
      title: 'إلغاء ربط مستلم تليجرام',
      message: `سيتم إلغاء ربط «${recipient.label}» فوراً، وسيتم إرسال تنبيه أمان فوري للمالك لتوثيق هذا الإجراء.`,
      confirmText: 'تأكيد إلغاء الربط',
      cancelText: 'تراجع',
    });
    if (!confirmed) return;
    setRevokingId(recipient.id);
    try {
      await ownerAlertsApi.revokeRecipient(recipient.id);
      toast.success('تم إلغاء ربط المستلم وتوثيق تنبيه الأمان');
      onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'تعذر إلغاء ربط المستلم');
    } finally {
      setRevokingId(null);
    }
  };

  const statusBadge = (status: string) => {
    if (status === 'active') return { bg: '#ecfdf5', color: '#047857', text: 'نشط ومربوط' };
    if (status === 'blocked_by_user') return { bg: '#fef2f2', color: '#b91c1c', text: 'البوت محظور لدى المستخدم' };
    return { bg: '#f1f5f9', color: '#64748b', text: 'ملغي الربط' };
  };

  return (
    <div style={CARD_STYLE}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap', marginBottom: '14px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span style={{ width: '3px', height: '16px', background: '#170e5e', borderRadius: '2px', display: 'inline-block' }} />
          <div>
            <h3 style={{ margin: 0, fontSize: '0.98rem', fontWeight: 700, color: '#0f172a' }}>
              حسابات تليجرام المربوطة (مستلمو التنبيهات والأدوار)
            </h3>
            <p style={{ margin: '2px 0 0', fontSize: '0.8rem', color: '#64748b' }}>
              {botConfigured
                ? `البوت المركزي جاهز (@${botUsername}) — اربط هاتف المالك أو أمين المخزن أو مسؤول المشتريات بصلاحيات معزولة.`
                : 'لم يتم ضبط متغيرات بوت رادار المالك على السيرفر بعد (OWNER_ALERTS_TELEGRAM_BOT_TOKEN / USERNAME).'}
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="primary"
          disabled={!botConfigured}
          onClick={() => {
            setLinkData(null);
            setRecipientRole('owner');
            setLabel('هاتف المالك');
            setModalOpen(true);
          }}
        >
          <PlusCircleIcon size={16} />
          <span>ربط حساب تليجرام</span>
        </Button>
      </div>

      {recipients.length === 0 ? (
        <div style={{ padding: '22px 16px', textAlign: 'center', background: '#f8fafc', borderRadius: '10px', border: '1px dashed #cbd5e1' }}>
          <QrCodeIcon size={28} color="#64748b" />
          <div style={{ marginTop: '8px', fontWeight: 700, fontSize: '0.88rem', color: '#1e293b' }}>
            لا يوجد أي حساب تليجرام مربوط حالياً
          </div>
          <div style={{ marginTop: '4px', fontSize: '0.78rem', color: '#64748b' }}>
            اضغط على «ربط حساب تليجرام» وامسح الرمز لبدء استلام التنبيهات وكشوف التحميل.
          </div>
        </div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="data-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <th>التسمية</th>
                <th>الدور على البوت</th>
                <th>حساب تليجرام</th>
                <th>الحالة</th>
                <th>تاريخ الربط</th>
                <th style={{ width: '200px' }}>إجراء</th>
              </tr>
            </thead>
            <tbody>
              {recipients.map((r) => {
                const badge = statusBadge(r.status);
                const role = r.recipientRole || 'owner';
                return (
                  <tr key={r.id}>
                    <td style={{ fontWeight: 700 }}>{r.label}</td>
                    <td>
                      {r.status !== 'revoked' ? (
                        <select
                          aria-label={`دور المستلم ${r.label}`}
                          value={role}
                          disabled={updatingRoleId === r.id}
                          onChange={(e) =>
                            void handleChangeRecipientRole(r, e.target.value as OwnerAlertRecipientRole)
                          }
                          style={{
                            height: '30px',
                            padding: '0 8px',
                            borderRadius: '8px',
                            border: '1px solid #cbd5e1',
                            fontSize: '0.78rem',
                            fontWeight: 600,
                            background: '#ffffff',
                            color: '#0f172a',
                          }}
                        >
                          {ROLE_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span style={{ fontSize: '0.78rem', color: '#64748b' }}>
                          {ROLE_OPTIONS.find((o) => o.value === role)?.label || 'المالك'}
                        </span>
                      )}
                    </td>
                    <td>
                      {r.telegramUsername ? `@${r.telegramUsername}` : r.telegramFirstName || 'حساب تليجرام'}{' '}
                      {r.telegramChatIdMasked ? <small style={{ color: '#64748b' }}>({r.telegramChatIdMasked})</small> : null}
                    </td>
                    <td>
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '3px 9px',
                          borderRadius: '999px',
                          fontSize: '0.74rem',
                          fontWeight: 700,
                          background: badge.bg,
                          color: badge.color,
                        }}
                      >
                        {badge.text}
                      </span>
                    </td>
                    <td style={{ color: '#64748b', fontSize: '0.78rem' }}>
                      {r.linkedAt ? new Date(r.linkedAt).toLocaleString('ar-EG') : '—'}
                    </td>
                    <td>
                      {r.status !== 'revoked' ? (
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'nowrap' }}>
                          <Button type="button" variant="secondary" onClick={() => setPrefsTarget(r)}>
                            <SlidersIcon size={14} />
                            <span>تفضيلات</span>
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            disabled={revokingId === r.id}
                            onClick={() => handleRevoke(r)}
                          >
                            <Trash2Icon size={14} />
                            <span>إلغاء</span>
                          </Button>
                        </div>
                      ) : (
                        <span style={{ color: '#94a3b8', fontSize: '0.76rem' }}>—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <StandardDialog
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="ربط حساب تليجرام عبر رمز QR"
        subtitle="الرابط مؤقت ولمرة واحدة فقط (صالح لمدة 10 دقائق) ومشفّر بـ SHA-256."
        width="560px"
        compact
        footerActions={
          <Button type="button" variant="secondary" onClick={() => setModalOpen(false)}>
            إغلاق
          </Button>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {!linkData ? (
            <>
              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                  دور المستلم وصلاحياته على البوت
                </label>
                <select
                  aria-label="دور المستلم الجديد"
                  value={recipientRole}
                  onChange={(e) => handleRoleSelectInModal(e.target.value as OwnerAlertRecipientRole)}
                  style={{
                    width: '100%',
                    height: '38px',
                    padding: '0 10px',
                    borderRadius: '8px',
                    border: '1px solid #cbd5e1',
                    fontSize: '0.84rem',
                    fontWeight: 600,
                    background: '#ffffff',
                    color: '#0f172a',
                  }}
                >
                  {ROLE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <div style={{ fontSize: '0.74rem', color: '#64748b', marginTop: '4px' }}>
                  {ROLE_OPTIONS.find((o) => o.value === recipientRole)?.desc}
                </div>
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                  اسم / صفة المستلم
                </label>
                <input
                  type="text"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  maxLength={80}
                  placeholder="مثال: هاتف المالك أو أمين المخزن الرئيسي"
                  style={{ width: '100%', height: '36px', padding: '0 10px', borderRadius: '8px', border: '1px solid #cbd5e1', fontSize: '0.84rem' }}
                />
              </div>

              <Button type="button" variant="primary" disabled={creating} onClick={handleGenerate}>
                <QrCodeIcon size={16} />
                <span>{creating ? 'جاري التوليد...' : 'توليد رمز QR ورابط الربط'}</span>
              </Button>
            </>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px' }}>
              <div
                style={{ padding: '12px', background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px' }}
                dangerouslySetInnerHTML={{ __html: qrSvg }}
              />
              <div style={{ fontSize: '0.8rem', fontWeight: 700, color: secondsLeft > 0 ? '#170e5e' : '#dc2626' }}>
                {secondsLeft > 0
                  ? `صالح لمدة ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')} — امسح الرمز واضغط Start في تليجرام`
                  : 'انتهت صلاحية الرمز — قم بتوليد رمز جديد'}
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
                <Button type="button" variant="secondary" onClick={handleCopy}>
                  <CopyIcon size={14} />
                  <span>نسخ الرابط</span>
                </Button>
                <a
                  href={linkData.deepLinkUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-primary"
                  style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                >
                  <LinkIcon size={14} />
                  <span>فتح في تليجرام مباشرة</span>
                </a>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.75rem', color: '#047857' }}>
                <ShieldCheckIcon size={14} />
                <span>يتم التحديث تلقائياً فور ضغط Start داخل تليجرام.</span>
              </div>
            </div>
          )}
        </div>
      </StandardDialog>

      <OwnerAlertsRecipientPrefsModal
        recipient={prefsTarget}
        settings={settings}
        onClose={() => setPrefsTarget(null)}
        onSaved={onChanged}
      />
    </div>
  );
}

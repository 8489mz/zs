import { useTranslation } from 'react-i18next';
import { stripInternalTxTag } from '../utils/van-note-display.utils';
import { useState } from 'react';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/shared/ui/button';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { systemConfirm, toast } from '@/shared/components/system-alert';
import { vanSalesApi, type VanDamagedSwapRecord } from '../api/van-sales.api';
import { RefreshCwIcon, FileTextIcon } from '@/shared/components/icons/AppIcons';
import { resolveCountBadge } from '@/shared/utils/count-badge';

// INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL: the supervisor review
// queue for damaged-swap requests. A rep's submit only parks the
// request as pending_approval — nothing leaves the van until the
// supervisor approves it here. Approval executes the stock moves +
// balanced journal in one transaction; rejection moves nothing.
export function VanDamagedSwapsAdminTab() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [selectedSwap, setSelectedSwap] = useState<VanDamagedSwapRecord | null>(null);
  const [rejectModalSwap, setRejectModalSwap] = useState<VanDamagedSwapRecord | null>(null);
  const [rejectReasonInput, setRejectReasonInput] = useState('');
  const [isRefreshing, setIsRefreshing] = useState(false);

  const {
    data: swaps = [],
    isLoading,
    refetch,
  } = useQuery<VanDamagedSwapRecord[]>({
    queryKey: ['van-admin-damaged-swaps', statusFilter],
    queryFn: () => vanSalesApi.listAdminDamagedSwaps({ status: statusFilter || undefined }),
    refetchInterval: 15000,
  });

  const handleManualRefresh = async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['van-admin-damaged-swaps'] }),
        queryClient.invalidateQueries({ queryKey: ['van-admin-pending-swaps-badge'] }),
        refetch(),
      ]);
      await new Promise((r) => setTimeout(r, 450));
      toast.success('تم تحديث طلبات الاستبدال التالف بنجاح');
    } catch {
      toast.error('حدث خطأ أثناء تحديث البيانات');
    } finally {
      setIsRefreshing(false);
    }
  };

  const pendingSwaps = swaps.filter((s) => s.status === 'pending_approval');
  const pendingReplacementQty = pendingSwaps.reduce((sum, s) => sum + Number(s.replacementQty || 0), 0);
  const approvedSwaps = swaps.filter((s) => s.status === 'approved');
  const rejectedSwaps = swaps.filter((s) => s.status === 'rejected');

  // Approve Mutation
  const approveMutation = useMutation({
    mutationFn: ({ id }: { id: number; tripId: number }) => vanSalesApi.approveDamagedSwap(id),
    onSuccess: (_data, variables) => {
      toast.success('تم قبول واعتماد طلب الاستبدال، وصُرف البديل وقُيد التالف بالمخزن بنجاح!');
      queryClient.invalidateQueries({ queryKey: ['van-admin-damaged-swaps'] });
      queryClient.invalidateQueries({ queryKey: ['van-admin-pending-swaps-badge'] });
      queryClient.invalidateQueries({ queryKey: ['van-sales-admin-trips'] });
      // INV-VAN-ADMIN-INVALIDATIONS (P10): the open trip-details dialog
      // reads ['van-trip-admin-details', tripId] — without this it keeps
      // its pre-approval snapshot until a full reload.
      queryClient.invalidateQueries({ queryKey: ['van-trip-admin-details', variables.tripId] });
      setSelectedSwap(null);
    },
    onError: (err: any) => {
      toast.error(err?.message || 'فشل اعتماد طلب الاستبدال');
    },
  });

  // Reject Mutation
  const rejectMutation = useMutation({
    mutationFn: ({ id, reason }: { id: number; reason: string; tripId: number }) => vanSalesApi.rejectDamagedSwap(id, reason),
    onSuccess: (_data, variables) => {
      toast.info('تم رفض طلب الاستبدال');
      queryClient.invalidateQueries({ queryKey: ['van-admin-damaged-swaps'] });
      queryClient.invalidateQueries({ queryKey: ['van-admin-pending-swaps-badge'] });
      // INV-VAN-ADMIN-INVALIDATIONS (P10): a rejected swap also changes
      // what the open trip-details dialog shows (swaps list + KPIs).
      queryClient.invalidateQueries({ queryKey: ['van-trip-admin-details', variables.tripId] });
      setSelectedSwap(null);
      setRejectModalSwap(null);
      setRejectReasonInput('');
    },
    onError: (err: any) => {
      toast.error(err?.message || 'فشل رفض طلب الاستبدال');
    },
  });

  const handleApprove = async (swap: VanDamagedSwapRecord) => {
    const ok = await systemConfirm({
      title: 'اعتماد وتنفيذ طلب الاستبدال التالف',
      message: `هل تود بالتأكيد اعتماد طلب الاستبدال #${swap.id} للمندوب "${swap.repName}" — صرف ${swap.replacementQty} من "${swap.replacementProductName}" مقابل استلام ${swap.damagedQty} تالف من "${swap.damagedProductName}"؟ سيتم صرف البديل من السيارة وتقييد التالف بموقع التالف فور الاعتماد.`,
      confirmText: 'اعتماد وتنفيذ الاستبدال',
      cancelText: 'إلغاء',
      variant: 'primary',
    });
    if (ok) {
      approveMutation.mutate({ id: swap.id, tripId: swap.tripId });
    }
  };

  const openRejectDialog = (swap: VanDamagedSwapRecord) => {
    setRejectModalSwap(swap);
    setRejectReasonInput('');
  };

  const confirmReject = () => {
    if (!rejectModalSwap) return;
    rejectMutation.mutate({
      id: rejectModalSwap.id,
      reason: rejectReasonInput.trim() || 'تم الرفض بواسطة الإدارة',
      tripId: rejectModalSwap.tripId,
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} dir="rtl">
      {/* KPI Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '14px' }}>
        <div style={{ background: '#ffffff', borderRadius: '12px', padding: '16px', border: '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.02)' }}>
          <span style={{ fontSize: '12px', fontWeight: 700, color: '#d97706', display: 'block' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s0', "طلبات استبدال قيد المراجعة والاعتماد")}</span>
          <span style={{ fontSize: '22px', fontWeight: 800, color: '#b45309', display: 'block', marginTop: '4px' }}>
            {resolveCountBadge({ isUnknown: isLoading, count: pendingSwaps.length })} <span style={{ fontSize: '13px', color: '#f59e0b' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s1', "طلب")}</span>
          </span>
        </div>

        <div style={{ background: '#ffffff', borderRadius: '12px', padding: '16px', border: '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.02)' }}>
          <span style={{ fontSize: '12px', fontWeight: 700, color: '#dc2626', display: 'block' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s2', "كمية البديل المطلوب صرفها")}</span>
          <span style={{ fontSize: '22px', fontWeight: 800, color: '#991b1b', display: 'block', marginTop: '4px' }}>
            {resolveCountBadge({ isUnknown: isLoading, count: pendingReplacementQty })} <span style={{ fontSize: '13px', color: '#fca5a5' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s3', "قطعة")}</span>
          </span>
        </div>

        <div style={{ background: '#ffffff', borderRadius: '12px', padding: '16px', border: '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.02)' }}>
          <span style={{ fontSize: '12px', fontWeight: 700, color: '#16a34a', display: 'block' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s4', "إجمالي الطلبات المعتمدة والمنفذة")}</span>
          <span style={{ fontSize: '22px', fontWeight: 800, color: '#15803d', display: 'block', marginTop: '4px' }}>
            {resolveCountBadge({ isUnknown: isLoading, count: approvedSwaps.length })} <span style={{ fontSize: '13px', color: '#86efac' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s5', "طلب")}</span>
          </span>
        </div>

        <div style={{ background: '#ffffff', borderRadius: '12px', padding: '16px', border: '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.02)' }}>
          <span style={{ fontSize: '12px', fontWeight: 700, color: '#170e5e', display: 'block' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s6', "إجمالي الطلبات المرفوضة")}</span>
          <span style={{ fontSize: '22px', fontWeight: 800, color: '#170e5e', display: 'block', marginTop: '4px' }}>
            {resolveCountBadge({ isUnknown: isLoading, count: rejectedSwaps.length })} <span style={{ fontSize: '13px', color: '#a5b4fc' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s7', "طلب")}</span>
          </span>
        </div>
      </div>

      {/* Filter Bar */}
      <div
        style={{
          background: '#ffffff',
          padding: '12px 16px',
          borderRadius: '12px',
          border: '1px solid #e2e8f0',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{ fontSize: '12px', fontWeight: 700, color: '#475569' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s8', "تصفية حسب الحالة:")}</span>
          <div style={{ display: 'flex', gap: '6px' }}>
            {[
              { label: t('delivery_reps.van_damaged_swaps_admin_tab.s9', "كافة الطلبات"), value: '' },
              { label: t('delivery_reps.van_damaged_swaps_admin_tab.s10', "قيد الاعتماد"), value: 'pending_approval' },
              { label: t('delivery_reps.van_damaged_swaps_admin_tab.s11', "تم الاعتماد"), value: 'approved' },
              { label: t('delivery_reps.van_damaged_swaps_admin_tab.s12', "مرفوض"), value: 'rejected' },
            ].map((f) => (
              <button
                key={f.value}
                type="button"
                onClick={() => setStatusFilter(f.value)}
                style={{
                  padding: '6px 12px',
                  borderRadius: '7px',
                  fontSize: '12px',
                  fontWeight: 600,
                  border: 'none',
                  cursor: 'pointer',
                  background: statusFilter === f.value ? '#170e5e' : '#f1f5f9',
                  color: statusFilter === f.value ? '#ffffff' : '#475569',
                  transition: 'none',
                }}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <button
          type="button"
          disabled={isRefreshing}
          onClick={handleManualRefresh}
          title={t('delivery_reps.van_damaged_swaps_admin_tab.s13', "تحديث قائمة طلبات الاستبدال من السيرفر")}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            background: 'transparent',
            border: '1px solid #cbd5e1',
            borderRadius: '8px',
            padding: '6px 12px',
            fontSize: '12px',
            fontWeight: 600,
            cursor: isRefreshing ? 'wait' : 'pointer',
            opacity: isRefreshing ? 0.75 : 1,
            color: '#334155',
          }}
        >
          <RefreshCwIcon
            size={14}
            className={isRefreshing ? 'spin-animation' : undefined}
            style={isRefreshing ? { animation: 'spin 0.75s linear infinite' } : undefined}
          />
          {isRefreshing ? t('delivery_reps.van_damaged_swaps_admin_tab.s14', "جارٍ التحديث...") : t('delivery_reps.van_damaged_swaps_admin_tab.s15', "تحديث")}
        </button>
      </div>

      {/* Table */}
      <div
        style={{
          background: '#ffffff',
          borderRadius: '12px',
          border: '1px solid #e2e8f0',
          boxShadow: '0 1px 3px rgba(0,0,0,0.02)',
          overflow: 'hidden',
        }}
      >
        {isLoading ? (
          <div style={{ padding: '60px', textAlign: 'center', color: '#94a3b8', fontWeight: 600 }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s16', "جاري تحميل طلبات الاستبدال...")}</div>
        ) : swaps.length === 0 ? (
          <div style={{ padding: '48px', textAlign: 'center', color: '#94a3b8' }}>
            <FileTextIcon size={40} color="#cbd5e1" />
            <h4 style={{ margin: '12px 0 4px', color: '#475569', fontSize: '15px', fontWeight: 800 }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s17', "لا توجد طلبات استبدال مطابقة")}</h4>
            <p style={{ margin: 0, fontSize: '12px' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s18', "طلبات الاستبدال التي يرسلها المناديب ستظهر هنا فور إرسالها.")}</p>
          </div>
        ) : (
          <table style={{ width: '100%', minWidth: 820, borderCollapse: 'collapse', textAlign: 'right', fontSize: '12.5px' }}>
            <thead>
              <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
                <th style={{ padding: '12px 14px', fontWeight: 700 }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s19', "رقم الطلب")}</th>
                <th style={{ padding: '12px 14px', fontWeight: 700 }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s20', "مندوب الفان")}</th>
                <th style={{ padding: '12px 14px', fontWeight: 700 }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s21', "العميل / المحل")}</th>
                <th style={{ padding: '12px 14px', fontWeight: 700 }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s22', "التالف المستلم")}</th>
                <th style={{ padding: '12px 14px', fontWeight: 700 }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s23', "البديل المطلوب")}</th>
                <th style={{ padding: '12px 14px', fontWeight: 700, textAlign: 'center' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s24', "فارق السعر")}</th>
                <th style={{ padding: '12px 14px', fontWeight: 700, textAlign: 'center' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s25', "الحالة")}</th>
                <th style={{ padding: '12px 14px', fontWeight: 700, textAlign: 'center' }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s26', "الإجراءات")}</th>
              </tr>
            </thead>
            <tbody>
              {swaps.map((s) => {
                return (
                  <tr key={s.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '12px 14px', fontFamily: 'monospace', fontWeight: 800, color: '#0f172a' }}>
                      #{s.id}
                    </td>
                    <td style={{ padding: '12px 14px', fontWeight: 700, color: '#0f172a' }}>
                      {s.repName}
                    </td>
                    <td style={{ padding: '12px 14px', fontWeight: 600, color: '#334155' }}>
                      {s.customerName || t('delivery_reps.van_damaged_swaps_admin_tab.s27', "عميل نقدي عام")}
                    </td>
                    <td style={{ padding: '12px 14px', color: '#475569' }}>
                      {s.damagedProductName} <strong style={{ color: '#0f172a' }}>× {s.damagedQty}</strong>
                    </td>
                    <td style={{ padding: '12px 14px', color: '#475569' }}>
                      {s.replacementProductName} <strong style={{ color: '#0f172a' }}>× {s.replacementQty}</strong>
                    </td>
                    <td style={{ padding: '12px 14px', textAlign: 'center', fontWeight: 800, color: Number(s.priceDifference) > 0 ? '#b45309' : Number(s.priceDifference) < 0 ? '#15803d' : '#0f172a' }}>
                      {Number(s.priceDifference) > 0 ? '+' : ''}{Number(s.priceDifference).toFixed(2)} <CurrencySymbol />
                    </td>
                    <td style={{ padding: '12px 14px', textAlign: 'center' }}>
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '3px 8px',
                          borderRadius: '12px',
                          fontSize: '11px',
                          fontWeight: 700,
                          backgroundColor:
                            s.status === 'approved'
                              ? '#dcfce7'
                              : s.status === 'rejected'
                              ? '#fee2e2'
                              : '#fef3c7',
                          color:
                            s.status === 'approved'
                              ? '#15803d'
                              : s.status === 'rejected'
                              ? '#b91c1c'
                              : '#b45309',
                          border: `1px solid ${
                            s.status === 'approved'
                              ? '#bbf7d0'
                              : s.status === 'rejected'
                              ? '#fecaca'
                              : '#fde68a'
                          }`,
                        }}
                      >
                        {s.status === 'approved'
                          ? t('delivery_reps.van_damaged_swaps_admin_tab.s28', "معتمد ومنفذ")
                          : s.status === 'rejected'
                          ? t('delivery_reps.van_damaged_swaps_admin_tab.s29', "مرفوض")
                          : t('delivery_reps.van_damaged_swaps_admin_tab.s30', "بانتظار الاعتماد")}
                      </span>
                    </td>
                    <td style={{ padding: '12px 14px', textAlign: 'center' }}>
                      <div style={{ display: 'flex', justifyContent: 'center', gap: '6px' }}>
                        <button
                          type="button"
                          onClick={() => setSelectedSwap(s)}
                          style={{
                            padding: '4px 8px',
                            borderRadius: '6px',
                            border: '1px solid #cbd5e1',
                            backgroundColor: '#ffffff',
                            color: '#334155',
                            fontSize: '11px',
                            fontWeight: 700,
                            cursor: 'pointer',
                          }}
                        >
                          {t('delivery_reps.van_damaged_swaps_admin_tab.s31', "معاينة")}
                        </button>
                        {s.status === 'pending_approval' && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleApprove(s)}
                              disabled={approveMutation.isPending}
                              style={{
                                padding: '4px 10px',
                                borderRadius: '6px',
                                border: 'none',
                                backgroundColor: '#15803d',
                                color: '#ffffff',
                                fontSize: '11px',
                                fontWeight: 700,
                                cursor: 'pointer',
                              }}
                            >
                              {t('delivery_reps.van_damaged_swaps_admin_tab.s32', "قبول")}
                            </button>
                            <button
                              type="button"
                              onClick={() => openRejectDialog(s)}
                              disabled={rejectMutation.isPending}
                              style={{
                                padding: '4px 8px',
                                borderRadius: '6px',
                                border: '1px solid #fca5a5',
                                backgroundColor: '#fef2f2',
                                color: '#b91c1c',
                                fontSize: '11px',
                                fontWeight: 700,
                                cursor: 'pointer',
                              }}
                            >
                              {t('delivery_reps.van_damaged_swaps_admin_tab.s33', "رفض")}
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Swap Details Modal */}
      {selectedSwap && (
        <StandardDialog
          open={Boolean(selectedSwap)}
          onClose={() => setSelectedSwap(null)}
          title={`تفاصيل طلب الاستبدال التالف #${selectedSwap.id}`}
          subtitle={`المندوب: ${selectedSwap.repName} • العميل: ${selectedSwap.customerName || 'عميل نقدي عام'}`}
          maxWidth="640px"
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }} dir="rtl">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '10px', backgroundColor: '#f8fafc', padding: '12px', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
              <div style={{ backgroundColor: '#fff1f2', border: '1px solid #fecdd3', borderRadius: '8px', padding: '10px 12px' }}>
                <span style={{ fontSize: '11px', color: '#9f1239', display: 'block', fontWeight: 700 }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s34', "التالف المستلم:")}</span>
                <strong style={{ fontSize: '13px', color: '#0f172a' }}>{selectedSwap.damagedProductName} × {selectedSwap.damagedQty}</strong>
                <span style={{ fontSize: '11.5px', color: '#881337', display: 'block', marginTop: '4px' }}>{selectedSwap.damageReason}</span>
              </div>
              <div style={{ backgroundColor: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '8px', padding: '10px 12px' }}>
                <span style={{ fontSize: '11px', color: '#166534', display: 'block', fontWeight: 700 }}>{t('delivery_reps.van_damaged_swaps_admin_tab.s35', "البديل المطلوب صرفه:")}</span>
                <strong style={{ fontSize: '13px', color: '#0f172a' }}>{selectedSwap.replacementProductName} × {selectedSwap.replacementQty}</strong>
                <span style={{ fontSize: '11.5px', color: '#14532d', display: 'block', marginTop: '4px' }}>
                  {t('delivery_reps.van_damaged_swaps_admin_tab.s36', "فارق السعر:")} {Number(selectedSwap.priceDifference) > 0 ? '+' : ''}{Number(selectedSwap.priceDifference).toFixed(2)} <CurrencySymbol />
                </span>
              </div>
            </div>

            {stripInternalTxTag(selectedSwap.notes) && (
              <div style={{ fontSize: '12px', color: '#475569', backgroundColor: '#f8fafc', padding: '10px 12px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                <strong>{t('delivery_reps.van_damaged_swaps_admin_tab.s37', "ملاحظات المندوب:")}</strong> {stripInternalTxTag(selectedSwap.notes)}
              </div>
            )}

            {selectedSwap.rejectedReason && (
              <div style={{ fontSize: '12px', color: '#991b1b', backgroundColor: '#fef2f2', padding: '10px 12px', borderRadius: '8px', border: '1px solid #fecaca' }}>
                <strong>{t('delivery_reps.van_damaged_swaps_admin_tab.s38', "سبب الرفض:")}</strong> {selectedSwap.rejectedReason}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '10px' }}>
              <Button variant="secondary" onClick={() => setSelectedSwap(null)}>
                {t('delivery_reps.van_damaged_swaps_admin_tab.s39', "إغلاق")}
              </Button>
              {selectedSwap.status === 'pending_approval' && (
                <>
                  <Button
                    variant="primary"
                    onClick={() => handleApprove(selectedSwap)}
                    style={{ backgroundColor: '#15803d', color: '#ffffff' }}
                  >
                    {t('delivery_reps.van_damaged_swaps_admin_tab.s40', "قبول وتنفيذ الاستبدال")}
                  </Button>
                  <Button
                    variant="danger"
                    onClick={() => openRejectDialog(selectedSwap)}
                    style={{ backgroundColor: '#dc2626', color: '#ffffff' }}
                  >
                    {t('delivery_reps.van_damaged_swaps_admin_tab.s41', "رفض الطلب")}
                  </Button>
                </>
              )}
            </div>
          </div>
        </StandardDialog>
      )}

      {/* Reject Reason Dialog */}
      {rejectModalSwap && (
        <StandardDialog
          open={Boolean(rejectModalSwap)}
          onClose={() => setRejectModalSwap(null)}
          title={`رفض طلب الاستبدال #${rejectModalSwap.id}`}
          subtitle={`المندوب: ${rejectModalSwap.repName} • العميل: ${rejectModalSwap.customerName || 'عميل نقدي عام'}`}
          maxWidth="480px"
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }} dir="rtl">
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                {t('delivery_reps.van_damaged_swaps_admin_tab.s42', "سبب رفض طلب الاستبدال")} <span style={{ color: '#dc2626' }}>*</span>
              </label>
              <textarea
                rows={3}
                placeholder={t('delivery_reps.van_damaged_swaps_admin_tab.s43', "وضح سبب الرفض ليظهر للمندوب في سجل الاستبدالات...")}
                value={rejectReasonInput}
                onChange={(e) => setRejectReasonInput(e.target.value)}
                style={{
                  width: '100%',
                  padding: '10px',
                  borderRadius: '8px',
                  border: '1px solid #cbd5e1',
                  fontSize: '13px',
                  boxSizing: 'border-box',
                }}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button variant="secondary" onClick={() => setRejectModalSwap(null)}>
                {t('delivery_reps.van_damaged_swaps_admin_tab.s44', "إلغاء")}
              </Button>
              <Button
                variant="danger"
                disabled={rejectMutation.isPending}
                onClick={confirmReject}
                style={{ backgroundColor: '#dc2626', color: '#ffffff' }}
              >
                {rejectMutation.isPending ? t('delivery_reps.van_damaged_swaps_admin_tab.s45', "جاري الرفض...") : t('delivery_reps.van_damaged_swaps_admin_tab.s46', "تأكيد رفض الطلب")}
              </Button>
            </div>
          </div>
        </StandardDialog>
      )}
    </div>
  );
}

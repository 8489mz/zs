import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { CustomSelect } from '@/shared/ui/custom-select';
import { ShieldCheckIcon, RefreshCwIcon, SearchIcon } from '@/shared/components/icons/AppIcons';
import { toast } from '@/shared/components/system-alert';
import { vanSalesApi } from '../../api/van-sales.api';
import { VanDiscountOtpHistoryItem } from './VanDiscountOtpHistoryItem';
import { VanDiscountOtpGeneratedCard, type GeneratedOtpState } from './VanDiscountOtpGeneratedCard';

export interface VanDiscountOtpDialogProps {
  open: boolean;
  onClose: () => void;
  reps: Array<{ id: number; name: string }>;
}

type StatusFilter = 'all' | 'active' | 'consumed' | 'revoked' | 'expired';

const PAGE_STEP = 25;
const MAX_LIMIT = 100;

const TTL_OPTIONS = [
  { value: '15', label: '15 دقيقة (موصى به)' },
  { value: '30', label: '30 دقيقة' },
  { value: '60', label: '60 دقيقة' },
];

const STATUS_TABS: Array<{ key: StatusFilter; label: string }> = [
  { key: 'all', label: 'الكل' },
  { key: 'active', label: 'نشط' },
  { key: 'consumed', label: 'مُستخدم' },
  { key: 'revoked', label: 'مُلغى' },
  { key: 'expired', label: 'منتهي' },
];

const LABEL_STYLE = { display: 'block', fontSize: '12px', fontWeight: 700, color: '#1e293b', marginBottom: '4px' } as const;

export function VanDiscountOtpDialog({ open, onClose, reps }: VanDiscountOtpDialogProps) {
  const queryClient = useQueryClient();
  const [selectedRepId, setSelectedRepId] = useState<string>('all');
  const [ttlMinutes, setTtlMinutes] = useState<string>('15');
  const [reason, setReason] = useState<string>('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [revokingId, setRevokingId] = useState<number | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchInput, setSearchInput] = useState<string>('');
  const [debouncedSearch, setDebouncedSearch] = useState<string>('');
  const [visibleLimit, setVisibleLimit] = useState<number>(PAGE_STEP);
  const [pageOffset, setPageOffset] = useState<number>(0);
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set());
  const [generatedOtp, setGeneratedOtp] = useState<GeneratedOtpState | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPageOffset(0);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const listQuery = useQuery({
    queryKey: ['van-discount-approval-otps', statusFilter, debouncedSearch, visibleLimit, pageOffset],
    queryFn: () =>
      vanSalesApi.listDiscountApprovalOtps({
        limit: visibleLimit,
        offset: pageOffset,
        status: statusFilter,
        search: debouncedSearch || undefined,
      }),
    enabled: open,
    refetchInterval: (query) => {
      if (!open) return false;
      const data = query.state.data;
      if (!data) return false;
      const hasLiveActive =
        data.activeCount !== undefined
          ? data.activeCount > 0
          : Boolean(data.items?.some((item) => item.status === 'active'));
      return hasLiveActive ? 5000 : false;
    },
  });

  const items = listQuery.data?.items || [];
  const totalCount = listQuery.data?.total ?? items.length;
  const hasMore = Boolean(listQuery.data?.hasMore);
  const activeCount = listQuery.data?.activeCount ?? items.filter((item) => item.status === 'active').length;
  const liveGeneratedItem = generatedOtp ? items.find((item) => item.id === generatedOtp.id) || null : null;
  const isPollingLive = open && activeCount > 0;

  const repOptions = [{ value: 'all', label: 'أي مندوب في المنشأة' }, ...reps.map((r) => ({ value: String(r.id), label: r.name }))];

  const handleGenerate = async () => {
    setIsGenerating(true);
    setCopiedCode(false);
    try {
      const res = await vanSalesApi.generateDiscountApprovalOtp({
        repId: selectedRepId !== 'all' ? Number(selectedRepId) : undefined,
        ttlMinutes: Number(ttlMinutes) || 15,
        reason: reason.trim() || undefined,
      });
      setGeneratedOtp({
        id: res.otp.id,
        code: res.otp.code,
        repName: res.otp.repName,
        ttlMinutes: res.otp.ttlMinutes,
        expiresAt: res.otp.expiresAt,
      });
      setReason('');
      setStatusFilter('all');
      setSearchInput('');
      setDebouncedSearch('');
      setPageOffset(0);
      toast.success('تم توليد كود الموافقة لمرة واحدة (OTP) بنجاح');
      await queryClient.invalidateQueries({ queryKey: ['van-discount-approval-otps'] });
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'تعذر توليد كود الموافقة');
    } finally {
      setIsGenerating(false);
    }
  };

  const handleCopyCode = async () => {
    if (!generatedOtp?.code) return;
    try {
      await navigator.clipboard.writeText(generatedOtp.code);
      setCopiedCode(true);
      toast.success('تم نسخ الكود — أمْلِه للمندوب بالتليفون');
    } catch {
      toast.error('تعذر النسخ التلقائي — انقل الأرقام يدوياً');
    }
  };

  const handleRevoke = async (id: number) => {
    setRevokingId(id);
    try {
      await vanSalesApi.revokeDiscountApprovalOtp(id);
      if (generatedOtp?.id === id) setGeneratedOtp(null);
      toast.success('تم إلغاء كود الموافقة بنجاح');
      await queryClient.invalidateQueries({ queryKey: ['van-discount-approval-otps'] });
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'تعذر إلغاء الكود');
    } finally {
      setRevokingId(null);
    }
  };

  const toggleExpand = (id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <StandardDialog
      open={open}
      onClose={onClose}
      title="توليد وسجل أكواد موافقة الخصم (OTP)"
      subtitle="كود من 6 أرقام يعمل على فاتورة واحدة فقط ثم يُلغى تلقائياً — مع سجل دائم لتفاصيل كل خصم وأصنافه"
      width="min(1140px, 95vw)"
      minHeight="min(510px, 84vh)"
      compact
    >
      <div dir="rtl" style={{ display: 'grid', gridTemplateColumns: '330px minmax(0, 1fr)', gap: '14px', alignItems: 'start' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', backgroundColor: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '12px' }}>
          <div>
            <label style={LABEL_STYLE}>المندوب المستفيد (اختياري)</label>
            <CustomSelect value={selectedRepId} onChange={setSelectedRepId} options={repOptions} placeholder="أي مندوب في المنشأة" />
          </div>
          <div>
            <label style={LABEL_STYLE}>مدة الصلاحية</label>
            <CustomSelect value={ttlMinutes} onChange={setTtlMinutes} options={TTL_OPTIONS} placeholder="15 دقيقة" />
          </div>
          <div>
            <label style={LABEL_STYLE}>السبب أو اسم العميل (اختياري للتوثيق)</label>
            <input
              type="text"
              maxLength={200}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="مثال: خصم جملة خاص لعميل ماركت النيل"
              style={{ width: '100%', height: '36px', padding: '6px 10px', fontSize: '12.5px', border: '1px solid #cbd5e1', borderRadius: '8px', backgroundColor: '#ffffff', boxSizing: 'border-box' }}
            />
          </div>
          <button
            type="button"
            disabled={isGenerating}
            onClick={() => void handleGenerate()}
            style={{
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '7px',
              width: '100%', height: '38px', backgroundColor: '#170e5e', color: '#ffffff',
              border: 'none', borderRadius: '8px', fontSize: '13px', fontWeight: 700,
              cursor: isGenerating ? 'not-allowed' : 'pointer', opacity: isGenerating ? 0.7 : 1,
            }}
          >
            <ShieldCheckIcon size={16} color="#ffffff" />
            {isGenerating ? 'جارٍ التوليد...' : 'توليد كود لمرة واحدة (6 أرقام)'}
          </button>

          {generatedOtp && (
            <VanDiscountOtpGeneratedCard
              generatedOtp={generatedOtp}
              liveItem={liveGeneratedItem}
              copiedCode={copiedCode}
              onCopyCode={() => void handleCopyCode()}
              onInspectDetails={(id) => setExpandedIds((prev) => new Set(prev).add(id))}
            />
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', border: '1px solid #e2e8f0', borderRadius: '10px', backgroundColor: '#ffffff', overflow: 'hidden', minWidth: 0 }}>
          <div style={{ padding: '8px 12px', backgroundColor: '#f8fafc', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '12.5px', fontWeight: 800, color: '#0f172a' }}>سجل الأكواد الدائم ({totalCount})</span>
              {isPollingLive && (
                <span style={{ fontSize: '10.5px', fontWeight: 700, color: '#166534', backgroundColor: '#dcfce7', borderRadius: '999px', padding: '2px 8px' }}>
                  متابعة حية كل 5 ث
                </span>
              )}
            </div>
            <button
              type="button"
              disabled={listQuery.isFetching}
              onClick={() => void listQuery.refetch()}
              data-testid="otp-history-refresh-btn"
              style={{
                display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '4px 10px',
                borderRadius: '7px', border: '1px solid #cbd5e1', backgroundColor: '#ffffff',
                color: '#1e293b', fontSize: '11.5px', fontWeight: 700, cursor: 'pointer',
              }}
            >
              <RefreshCwIcon size={13} color="#170e5e" />
              <span>{listQuery.isFetching ? 'جارٍ التحديث...' : 'تحديث'}</span>
            </button>
          </div>

          <div style={{ padding: '8px 10px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
              {STATUS_TABS.map((tab) => {
                const isActive = statusFilter === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    onClick={() => {
                      setStatusFilter(tab.key);
                      setPageOffset(0);
                    }}
                    style={{
                      padding: '4px 9px', borderRadius: '7px',
                      border: isActive ? '1px solid #170e5e' : '1px solid #e2e8f0',
                      backgroundColor: isActive ? '#170e5e' : '#f8fafc',
                      color: isActive ? '#ffffff' : '#334155',
                      fontSize: '11.5px', fontWeight: 600, boxSizing: 'border-box', cursor: 'pointer',
                    }}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
            <div style={{ position: 'relative', flex: '1 1 210px', maxWidth: '280px' }}>
              <span style={{ position: 'absolute', right: '9px', top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', display: 'flex' }}>
                <SearchIcon size={13} color="#94a3b8" />
              </span>
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="بحث بالعميل، الفاتورة، أو المندوب..."
                style={{ width: '100%', height: '30px', padding: '4px 28px 4px 8px', fontSize: '12px', border: '1px solid #cbd5e1', borderRadius: '7px', backgroundColor: '#ffffff', boxSizing: 'border-box' }}
              />
            </div>
          </div>

          <div className="thin-scrollbar" style={{ height: '330px', maxHeight: '330px', overflowY: 'auto', padding: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {listQuery.isLoading ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#64748b', fontSize: '12.5px' }}>
                جارٍ تحميل سجل الأكواد...
              </div>
            ) : items.length === 0 ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#64748b', fontSize: '12.5px', textAlign: 'center', padding: '16px' }}>
                لا توجد أكواد مطابقة للفلتر الحالي — جميع الأكواد السابقة محفوظة بشكل دائم.
              </div>
            ) : (
              <>
                {items.map((item) => (
                  <VanDiscountOtpHistoryItem
                    key={item.id}
                    item={item}
                    expanded={expandedIds.has(item.id)}
                    isRevoking={revokingId === item.id}
                    onToggleExpand={toggleExpand}
                    onRevoke={(id) => void handleRevoke(id)}
                  />
                ))}
                {(hasMore || pageOffset > 0) && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', paddingTop: '6px' }}>
                    {pageOffset > 0 && (
                      <button
                        type="button"
                        onClick={() => setPageOffset((prev) => Math.max(0, prev - visibleLimit))}
                        style={{ padding: '5px 12px', borderRadius: '7px', border: '1px solid #cbd5e1', backgroundColor: '#ffffff', color: '#1e293b', fontSize: '11.5px', fontWeight: 700, cursor: 'pointer' }}
                      >
                        الصفحة السابقة
                      </button>
                    )}
                    {hasMore && visibleLimit < MAX_LIMIT && pageOffset === 0 ? (
                      <button
                        type="button"
                        onClick={() => setVisibleLimit((prev) => Math.min(MAX_LIMIT, prev + PAGE_STEP))}
                        style={{ padding: '5px 14px', borderRadius: '7px', border: '1px solid #cbd5e1', backgroundColor: '#f8fafc', color: '#170e5e', fontSize: '11.5px', fontWeight: 700, cursor: 'pointer' }}
                      >
                        عرض المزيد (المتبقي {Math.max(0, totalCount - items.length)} سجل)
                      </button>
                    ) : hasMore ? (
                      <button
                        type="button"
                        onClick={() => setPageOffset((prev) => prev + visibleLimit)}
                        style={{ padding: '5px 12px', borderRadius: '7px', border: '1px solid #cbd5e1', backgroundColor: '#f8fafc', color: '#170e5e', fontSize: '11.5px', fontWeight: 700, cursor: 'pointer' }}
                      >
                        الصفحة التالية
                      </button>
                    ) : null}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </StandardDialog>
  );
}

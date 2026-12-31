import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { CustomSelect } from '@/shared/components/CustomSelect';
import { Button } from '@/shared/ui/button';
import { DecimalTextInput, parseDecimalInput } from '@/shared/ui/decimal-input';
import { toast } from '@/shared/components/system-alert';
import { AlertTriangleIcon } from '@/shared/components/icons/AppIcons';
import { formatCurrency } from '@/lib/format';
import { treasuryApi, type TreasuryReconciliationAccount } from '@/shared/api/treasury.api';

interface Props {
  open: boolean;
  onClose: () => void;
}

function makeRequestKey(): string {
  return `treasury-recon-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function TreasuryReconciliationModal({ open, onClose }: Props) {
  const queryClient = useQueryClient();
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [countedBalance, setCountedBalance] = useState<string>('');
  const [ownerDrawingPortion, setOwnerDrawingPortion] = useState<string>('');
  const [varianceClassification, setVarianceClassification] = useState<
    'cash_variance' | 'bank_fee' | 'owner_drawing' | 'adjustment_loss' | 'other_income'
  >('cash_variance');
  const [reason, setReason] = useState<string>('');
  const [requestKey, setRequestKey] = useState<string>(() => makeRequestKey());

  const overviewQuery = useQuery({
    queryKey: ['treasury', 'reconciliation'],
    queryFn: () => treasuryApi.getReconciliationOverview(),
    enabled: open,
    staleTime: 0,
  });

  const accounts: TreasuryReconciliationAccount[] = useMemo(
    () => overviewQuery.data?.accounts || [],
    [overviewQuery.data?.accounts],
  );
  const selectedAccount = useMemo(
    () => accounts.find((a) => a.id === selectedAccountId) || null,
    [accounts, selectedAccountId],
  );

  useEffect(() => {
    if (!open || accounts.length === 0) return;
    if (!selectedAccountId || !accounts.some((a) => a.id === selectedAccountId)) {
      const preferred = accounts.find((a) => a.code === '1111') || accounts.find((a) => !a.lockedByOpenShift) || accounts[0];
      setSelectedAccountId(preferred.id);
      setCountedBalance(String(preferred.bookBalance));
      setOwnerDrawingPortion('');
      setVarianceClassification(preferred.isPhysicalCash ? 'cash_variance' : 'adjustment_loss');
      setReason('');
      setRequestKey(makeRequestKey());
    }
  }, [open, accounts, selectedAccountId]);

  const parsedCounted = parseDecimalInput(countedBalance);
  const countedNum = parsedCounted.ok && parsedCounted.value != null ? parsedCounted.value : NaN;
  const bookNum = selectedAccount?.bookBalance ?? 0;
  const variance = Number.isFinite(countedNum) ? Math.round((countedNum - bookNum) * 1000) / 1000 : 0;
  const shortage = variance < 0 ? Math.abs(variance) : 0;

  const parsedOwnerPortion = parseDecimalInput(ownerDrawingPortion || '0');
  const ownerPortionNum = parsedOwnerPortion.ok && parsedOwnerPortion.value != null ? parsedOwnerPortion.value : 0;

  const submitMutation = useMutation({
    mutationFn: () => {
      if (!selectedAccount) throw new Error('اختر الحساب أولاً');
      if (selectedAccount.lockedByOpenShift) {
        throw new Error('أغلق الورديات المفتوحة من شاشة الدرج النقدي قبل جرد حساب 1110');
      }
      if (!Number.isFinite(countedNum)) throw new Error('أدخل الرصيد الفعلي المعدود');
      if (reason.trim().length < 3) throw new Error('سبب الجرد والتسوية إجباري');
      return treasuryApi.createReconciliation({
        accountId: Number(selectedAccount.id),
        countedBalance: countedNum,
        reason: reason.trim(),
        ownerDrawingPortion: shortage > 0 && ownerPortionNum > 0 ? ownerPortionNum : 0,
        varianceClassification: selectedAccount.isPhysicalCash ? 'cash_variance' : varianceClassification,
        requestKey,
      });
    },
    onSuccess: (res) => {
      toast.success(
        res.variance === 0
          ? 'تم توثيق الجرد بنجاح — الرصيد مطابق تماماً.'
          : 'تمت تسوية فرق الجرد وترحيل القيد المحاسبي وحركة الخزينة بنجاح.',
      );
      setReason('');
      setOwnerDrawingPortion('');
      setRequestKey(makeRequestKey());
      void queryClient.invalidateQueries({ queryKey: ['treasury'] });
      void queryClient.invalidateQueries({ queryKey: ['accounting', 'accounts'] });
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : 'تعذر تنفيذ جرد ومطابقة الخزينة');
    },
  });

  const inputStyle: React.CSSProperties = {
    width: '100%',
    height: '34px',
    border: '1px solid #cbd5e1',
    borderRadius: '7px',
    padding: '0 10px',
    fontSize: '12.5px',
    background: '#ffffff',
    boxSizing: 'border-box',
  };

  return (
    <StandardDialog
      open={open}
      onClose={onClose}
      compact
      maxWidth="1060px"
      minHeight="min(540px, 85vh)"
      title="جرد ومطابقة الخزينة والحسابات النقدية"
      subtitle="مقارنة الرصيد الفعلي بالرصيد الدفتري وتوثيق الفروقات بقيد محاسبي وحركة خزينة متطابقين"
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }} dir="rtl">
          <span style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 600 }}>
            {overviewQuery.data?.openShiftCount
              ? `توجد ${overviewQuery.data.openShiftCount} وردية مفتوحة — جرد درج الكاشير (1110) يتم بعد إغلاق الورديات`
              : 'كافة حسابات الخزينة والبنوك متاحة للمطابقة والجرد'}
          </span>
          <Button type="button" variant="secondary" onClick={onClose}>
            إغلاق
          </Button>
        </div>
      }
    >
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.15fr)', gap: '12px', alignItems: 'start' }} dir="rtl">
        {/* Column 1: Count & Reconcile Form */}
        <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '12px', display: 'flex', flexDirection: 'column', gap: '9px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
              الحساب المراد جرده
            </label>
            <CustomSelect
              value={selectedAccountId}
              onChange={(val) => {
                setSelectedAccountId(val);
                const acc = accounts.find((a) => a.id === val);
                if (acc) {
                  setCountedBalance(String(acc.bookBalance));
                  setVarianceClassification(acc.isPhysicalCash ? 'cash_variance' : 'adjustment_loss');
                }
                setOwnerDrawingPortion('');
                setRequestKey(makeRequestKey());
              }}
              options={accounts.map((a) => ({
                value: a.id,
                label: `${a.code} - ${a.nameAr} (دفتري: ${formatCurrency(a.bookBalance)})${a.lockedByOpenShift ? ' — وردية مفتوحة' : ''}`,
              }))}
            />
          </div>

          {selectedAccount?.lockedByOpenShift && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', padding: '8px 10px', fontSize: '12px', color: '#991b1b', fontWeight: 600 }}>
              <AlertTriangleIcon size={16} color="#dc2626" />
              <span>أغلِق جميع الورديات المفتوحة أولاً من شاشة الدرج النقدي قبل جرد حساب درج الكاشير (1110).</span>
            </div>
          )}

          {selectedAccount && !selectedAccount.isPhysicalCash && (
            <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px', padding: '7px 10px', fontSize: '11.5px', color: '#92400e', fontWeight: 600 }}>
              راجع التحويلات المعلقة وتصحيح قنوات الدفع/التحصيل قبل تسوية فروقات البنك أو إنستاباي أو المحافظ.
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
            <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '7px 10px' }}>
              <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>الرصيد الدفتري الحالي</div>
              <div style={{ fontSize: '14px', fontWeight: 800, color: '#0f172a', marginTop: '2px' }}>
                {overviewQuery.isLoading ? '—' : formatCurrency(bookNum)}
              </div>
            </div>
            <div
              style={{
                background: variance === 0 ? '#f0fdf4' : variance < 0 ? '#fef2f2' : '#eff6ff',
                border: `1px solid ${variance === 0 ? '#bbf7d0' : variance < 0 ? '#fecaca' : '#bfdbfe'}`,
                borderRadius: '8px',
                padding: '7px 10px',
              }}
            >
              <div style={{ fontSize: '11px', color: '#475569', fontWeight: 600 }}>الفارق (الفعلي − الدفتري)</div>
              <div
                style={{
                  fontSize: '14px',
                  fontWeight: 800,
                  color: variance === 0 ? '#15803d' : variance < 0 ? '#b91c1c' : '#1d4ed8',
                  marginTop: '2px',
                }}
              >
                {variance === 0 ? 'مطابق (0.00)' : variance < 0 ? `عجز ${formatCurrency(variance)}` : `زيادة +${formatCurrency(variance)}`}
              </div>
            </div>
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
              الرصيد الفعلي المعدود
            </label>
            <DecimalTextInput
              aria-label="الرصيد الفعلي المعدود"
              step="0.01"
              value={countedBalance}
              onValueChange={(v) => {
                setCountedBalance(v);
                setRequestKey(makeRequestKey());
              }}
              style={{ ...inputStyle, fontWeight: 800 }}
            />
          </div>

          {shortage > 0 && selectedAccount?.isPhysicalCash && (
            <div style={{ background: '#eef2ff', border: '1px solid #c7d2fe', borderRadius: '8px', padding: '8px 10px' }}>
              <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#170e5e', marginBottom: '4px' }}>
                جزء مسحوبات مالك من هذا العجز (اختياري — يُرحّل على 3300 بدل عجز 7210)
              </label>
              <DecimalTextInput
                aria-label="جزء مسحوبات المالك"
                min="0"
                step="0.01"
                value={ownerDrawingPortion}
                onValueChange={(v) => {
                  setOwnerDrawingPortion(v);
                  setRequestKey(makeRequestKey());
                }}
                placeholder={`بحد أقصى ${shortage.toFixed(2)}`}
                style={inputStyle}
              />
            </div>
          )}

          {variance !== 0 && selectedAccount && !selectedAccount.isPhysicalCash && (
            <div>
              <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                توجيه حساب الفارق
              </label>
              <CustomSelect
                value={varianceClassification}
                onChange={(v) =>
                  setVarianceClassification(
                    v as 'cash_variance' | 'bank_fee' | 'owner_drawing' | 'adjustment_loss' | 'other_income',
                  )
                }
                options={
                  shortage > 0
                    ? [
                        { value: 'adjustment_loss', label: 'فروق تسوية (7200)' },
                        { value: 'bank_fee', label: 'مصاريف وعمولات بنكية (6800)' },
                        { value: 'owner_drawing', label: 'مسحوبات مالك (3300)' },
                      ]
                    : [
                        { value: 'other_income', label: 'إيرادات أخرى / فائض تسوية (7100)' },
                        { value: 'owner_drawing', label: 'رد مسحوبات / إيداع مالك (3300)' },
                      ]
                }
              />
            </div>
          )}

          <div>
            <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
              سبب الجرد والتسوية (إجباري)
            </label>
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="مثال: جرد الخزينة الأسبوعي وتوثيق الرصيد الفعلي"
              style={inputStyle}
            />
          </div>

          <Button
            type="button"
            variant="primary"
            disabled={
              submitMutation.isPending ||
              !selectedAccount ||
              selectedAccount.lockedByOpenShift ||
              !Number.isFinite(countedNum) ||
              reason.trim().length < 3 ||
              ownerPortionNum > shortage
            }
            onClick={() => submitMutation.mutate()}
            style={{ backgroundColor: '#170e5e', color: '#ffffff', fontWeight: 700, width: '100%' }}
          >
            {submitMutation.isPending
              ? 'جاري اعتماد الجرد...'
              : variance === 0
                ? 'توثيق الجرد المطابق'
                : 'اعتماد الجرد وترحيل قيد التسوية'}
          </Button>
        </div>

        {/* Column 2: Recent Reconciliations History */}
        <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ fontSize: '12.5px', fontWeight: 800, color: '#0f172a' }}>سجل عمليات الجرد والمطابقة</div>
          <div style={{ height: '340px', minHeight: '340px', maxHeight: '340px', overflowY: 'auto', boxSizing: 'border-box' }} className="thin-scrollbar">
            {overviewQuery.isLoading ? (
              <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b', fontSize: '12.5px' }}>
                جاري تحميل سجل الجرد...
              </div>
            ) : (overviewQuery.data?.reconciliations || []).length === 0 ? (
              <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#94a3b8', fontSize: '12.5px' }}>
                لا توجد عمليات جرد مسجلة بعد
              </div>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                <thead>
                  <tr style={{ background: '#f8fafc', textAlign: 'right' }}>
                    <th style={{ padding: '7px 8px', color: '#475569', fontWeight: 600 }}>الحساب</th>
                    <th style={{ padding: '7px 8px', color: '#475569', fontWeight: 600 }}>دفتري</th>
                    <th style={{ padding: '7px 8px', color: '#475569', fontWeight: 600 }}>فعلي</th>
                    <th style={{ padding: '7px 8px', color: '#475569', fontWeight: 600 }}>الفارق</th>
                    <th style={{ padding: '7px 8px', color: '#475569', fontWeight: 600 }}>السبب</th>
                  </tr>
                </thead>
                <tbody>
                  {(overviewQuery.data?.reconciliations || []).map((r) => (
                    <tr key={r.id} style={{ borderTop: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '7px 8px', fontWeight: 600 }}>{r.accountCode} - {r.accountName}</td>
                      <td style={{ padding: '7px 8px', whiteSpace: 'nowrap' }}>{formatCurrency(r.bookBalance)}</td>
                      <td style={{ padding: '7px 8px', whiteSpace: 'nowrap' }}>{formatCurrency(r.countedBalance)}</td>
                      <td
                        style={{
                          padding: '7px 8px',
                          whiteSpace: 'nowrap',
                          fontWeight: 700,
                          color: r.variance === 0 ? '#15803d' : r.variance < 0 ? '#b91c1c' : '#1d4ed8',
                        }}
                      >
                        {r.variance === 0 ? 'مطابق' : formatCurrency(r.variance)}
                      </td>
                      <td style={{ padding: '7px 8px', color: '#475569' }}>
                        {r.reason}
                        {r.ownerDrawingPortion > 0 ? ` (مسحوبات مالك: ${formatCurrency(r.ownerDrawingPortion)})` : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </StandardDialog>
  );
}

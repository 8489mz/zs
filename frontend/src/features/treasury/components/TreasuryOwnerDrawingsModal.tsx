import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { CustomSelect } from '@/shared/ui/custom-select';
import { Button } from '@/shared/ui/button';
import { DecimalTextInput, parseDecimalInput } from '@/shared/ui/decimal-input';
import { toast } from '@/shared/components/system-alert';
import { formatCurrency, todayLocalDateKey } from '@/lib/format';
import { treasuryApi, type TreasuryCashBankAccount } from '@/shared/api/treasury.api';

interface Props {
  open: boolean;
  onClose: () => void;
}

function makeRequestKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function TreasuryOwnerDrawingsModal({ open, onClose }: Props) {
  const queryClient = useQueryClient();
  const [direction, setDirection] = useState<'withdrawal' | 'injection'>('withdrawal');
  const [cashSource, setCashSource] = useState<'main_treasury' | 'bank' | 'cash_drawer'>('main_treasury');
  const [sourceAccountId, setSourceAccountId] = useState<string>('');
  const [amount, setAmount] = useState<string>('');
  const [date, setDate] = useState<string>(() => todayLocalDateKey());
  const [note, setNote] = useState<string>('');
  const [requestKey, setRequestKey] = useState<string>(() => makeRequestKey('owner-draw'));

  const drawingsQuery = useQuery({
    queryKey: ['treasury', 'owner-drawings'],
    queryFn: () => treasuryApi.listOwnerDrawings({ page: 1, pageSize: 15 }),
    enabled: open,
    staleTime: 0,
  });

  const accountsQuery = useQuery({
    queryKey: ['treasury', 'cash-bank-accounts'],
    queryFn: () => treasuryApi.listCashBankAccounts(),
    enabled: open,
  });

  const bankWalletAccounts = useMemo(() => {
    const list: TreasuryCashBankAccount[] = accountsQuery.data || [];
    return list.filter((a) => a.code !== '1110' && a.code !== '1111');
  }, [accountsQuery.data]);

  useEffect(() => {
    if (!open) return;
    setDirection('withdrawal');
    setCashSource('main_treasury');
    setAmount('');
    setDate(todayLocalDateKey());
    setNote('');
    setRequestKey(makeRequestKey('owner-draw'));
  }, [open]);

  useEffect(() => {
    if (cashSource === 'bank' && !sourceAccountId && bankWalletAccounts.length > 0) {
      setSourceAccountId(bankWalletAccounts[0].id);
    }
  }, [cashSource, sourceAccountId, bankWalletAccounts]);

  const parsedAmount = parseDecimalInput(amount);
  const amountNum = parsedAmount.ok && parsedAmount.value != null ? parsedAmount.value : 0;

  const submitMutation = useMutation({
    mutationFn: () => {
      if (!(amountNum > 0)) throw new Error('يرجى إدخال مبلغ أكبر من صفر');
      return treasuryApi.createOwnerDrawing({
        direction,
        amount: amountNum,
        date,
        cashSource,
        sourceAccountId: cashSource === 'bank' && sourceAccountId ? Number(sourceAccountId) : undefined,
        note: note.trim() || undefined,
        requestKey,
      });
    },
    onSuccess: () => {
      toast.success(
        direction === 'withdrawal'
          ? 'تم تسجيل مسحوبات المالك على حساب 3300 بنجاح دون المساس بصافي الربح.'
          : 'تم تسجيل رد المسحوبات / إيداع المالك على حساب 3300 بنجاح.',
      );
      setAmount('');
      setNote('');
      setRequestKey(makeRequestKey('owner-draw'));
      void queryClient.invalidateQueries({ queryKey: ['treasury'] });
      void queryClient.invalidateQueries({ queryKey: ['accounting', 'accounts'] });
      void queryClient.invalidateQueries({ queryKey: ['cashier-shifts'] });
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : 'تعذر تسجيل حركة مسحوبات المالك');
    },
  });

  const summary = drawingsQuery.data?.summary;
  const drawings = drawingsQuery.data?.drawings || [];
  const openShift = drawingsQuery.data?.actorOpenShift;
  const mainTreasuryAccount = (accountsQuery.data || []).find((a) => a.code === '1111');
  const bankBalanceTotal = bankWalletAccounts.reduce((sum, a) => sum + (a.balance || 0), 0);
  const sourceBalances: Array<{ key: string; label: string; balance: number | null }> = [
    { key: 'main_treasury', label: 'الخزينة الرئيسية (1111)', balance: mainTreasuryAccount?.balance ?? null },
    { key: 'bank', label: 'البنك / إنستاباي / المحفظة', balance: accountsQuery.data ? bankBalanceTotal : null },
    ...(openShift
      ? [{ key: 'cash_drawer', label: `درج ورديتي (${openShift.docNo}) — المتوقع`, balance: openShift.expectedCash }]
      : []),
  ];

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
      maxWidth="1040px"
      minHeight="min(540px, 85vh)"
      title="مسحوبات وإيداعات المالك (حساب 3300)"
      subtitle="سحب صافي الربح أو المسحوبات الشخصية ورد السلف بحساب حقوق ملكية موحد دون التأثير على قائمة الدخل"
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }} dir="rtl">
          <span style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 600 }}>
            المسحوبات تخفّض حقوق الملكية فقط وتُبقي صافي ربح الفترة ظاهراً بدقة
          </span>
          <Button type="button" variant="secondary" onClick={onClose}>
            إغلاق
          </Button>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }} dir="rtl">
        {/* KPI Strip: all-years profit so withdrawing prior-year profit never reads negative */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: '8px' }}>
          <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '8px 10px' }}>
            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>أرباح محتجزة وسنين سابقة</div>
            <div style={{ fontSize: '14px', fontWeight: 800, color: '#15803d', marginTop: '2px' }}>
              {drawingsQuery.isLoading ? '—' : formatCurrency(summary?.priorYearsProfit ?? 0)}
            </div>
          </div>
          <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '8px 10px' }}>
            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>صافي ربح السنة ({summary?.currentYear || '—'})</div>
            <div style={{ fontSize: '14px', fontWeight: 800, color: '#15803d', marginTop: '2px' }}>
              {drawingsQuery.isLoading ? '—' : formatCurrency(summary?.currentYearNetProfit ?? 0)}
            </div>
          </div>
          <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '8px 10px' }}>
            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>إجمالي الربح المتاح للسحب</div>
            <div style={{ fontSize: '14px', fontWeight: 800, color: '#0f172a', marginTop: '2px' }}>
              {drawingsQuery.isLoading ? '—' : formatCurrency(summary?.totalAvailableProfit ?? 0)}
            </div>
          </div>
          <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '8px 10px' }}>
            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>رصيد مسحوبات المالك (3300)</div>
            <div style={{ fontSize: '14px', fontWeight: 800, color: '#b45309', marginTop: '2px' }}>
              {drawingsQuery.isLoading ? '—' : formatCurrency(summary?.equityAccountBalance ?? 0)}
            </div>
          </div>
          <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '8px 10px' }}>
            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>المتبقي بعد المسحوبات</div>
            <div style={{ fontSize: '14px', fontWeight: 800, color: '#170e5e', marginTop: '2px' }}>
              {drawingsQuery.isLoading ? '—' : formatCurrency(summary?.remainingAfterDrawings ?? 0)}
            </div>
          </div>
        </div>

        {/* Source balances: where the money actually is, before choosing */}
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${sourceBalances.length}, minmax(0, 1fr))`, gap: '8px' }}>
          {sourceBalances.map((src) => (
            <button
              key={src.key}
              type="button"
              onClick={() => {
                setCashSource(src.key as 'main_treasury' | 'bank' | 'cash_drawer');
                setRequestKey(makeRequestKey('owner-draw'));
              }}
              style={{
                textAlign: 'right',
                background: cashSource === src.key ? '#eef2ff' : '#ffffff',
                border: cashSource === src.key ? '1px solid #170e5e' : '1px solid #e2e8f0',
                borderRadius: '8px',
                padding: '8px 10px',
                cursor: 'pointer',
                boxSizing: 'border-box',
              }}
            >
              <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>{src.label}</div>
              <div style={{ fontSize: '14px', fontWeight: 800, color: '#0f172a', marginTop: '2px' }}>
                {src.balance == null ? '—' : formatCurrency(src.balance)}
              </div>
            </button>
          ))}
        </div>

        {/* 2-Column Body */}
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 0.95fr) minmax(0, 1.25fr)', gap: '12px', alignItems: 'start' }}>
          {/* Column 1: Entry Form */}
          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '12px', display: 'flex', flexDirection: 'column', gap: '9px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
              <button
                type="button"
                onClick={() => {
                  setDirection('withdrawal');
                  setRequestKey(makeRequestKey('owner-draw'));
                }}
                style={{
                  padding: '7px 10px',
                  borderRadius: '7px',
                  border: direction === 'withdrawal' ? '1px solid #170e5e' : '1px solid #cbd5e1',
                  background: direction === 'withdrawal' ? '#170e5e' : '#f8fafc',
                  color: direction === 'withdrawal' ? '#ffffff' : '#334155',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  boxSizing: 'border-box',
                }}
              >
                سحب مالك (أرباح / شخصي)
              </button>
              <button
                type="button"
                onClick={() => {
                  setDirection('injection');
                  setRequestKey(makeRequestKey('owner-draw'));
                }}
                style={{
                  padding: '7px 10px',
                  borderRadius: '7px',
                  border: direction === 'injection' ? '1px solid #15803d' : '1px solid #cbd5e1',
                  background: direction === 'injection' ? '#15803d' : '#f8fafc',
                  color: direction === 'injection' ? '#ffffff' : '#334155',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  boxSizing: 'border-box',
                }}
              >
                رد سلفة / إيداع مالك
              </button>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                {direction === 'withdrawal' ? 'مصدر الصرف' : 'وجهة الإيداع'}
              </label>
              <CustomSelect
                value={cashSource}
                onChange={(val) => {
                  setCashSource(val as 'main_treasury' | 'bank' | 'cash_drawer');
                  setRequestKey(makeRequestKey('owner-draw'));
                }}
                options={[
                  { value: 'main_treasury', label: `الخزينة الرئيسية (1111) — الرصيد ${mainTreasuryAccount ? formatCurrency(mainTreasuryAccount.balance) : '—'}` },
                  { value: 'bank', label: `البنك / إنستاباي / المحفظة الإلكترونية — الرصيد ${formatCurrency(bankBalanceTotal)}` },
                  ...(openShift
                    ? [{ value: 'cash_drawer', label: `درج ورديتي المفتوحة (${openShift.docNo}) — المتوقع ${formatCurrency(openShift.expectedCash)}` }]
                    : []),
                ]}
              />
            </div>

            {cashSource === 'bank' && bankWalletAccounts.length > 0 && (
              <div>
                <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                  الحساب البنكي / المحفظة
                </label>
                <CustomSelect
                  value={sourceAccountId}
                  onChange={(val) => {
                    setSourceAccountId(val);
                    setRequestKey(makeRequestKey('owner-draw'));
                  }}
                  options={bankWalletAccounts.map((a) => ({
                    value: a.id,
                    label: `${a.code} - ${a.nameAr} (${formatCurrency(a.balance)})`,
                  }))}
                />
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                  المبلغ
                </label>
                <DecimalTextInput
                  aria-label="مبلغ حركة المالك"
                  min="0"
                  step="0.01"
                  value={amount}
                  onValueChange={(v) => {
                    setAmount(v);
                    setRequestKey(makeRequestKey('owner-draw'));
                  }}
                  placeholder="0.00"
                  style={inputStyle}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                  التاريخ
                </label>
                <input
                  type="date"
                  value={date}
                  onChange={(e) => {
                    setDate(e.target.value);
                    setRequestKey(makeRequestKey('owner-draw'));
                  }}
                  style={inputStyle}
                />
              </div>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                البيان / السبب
              </label>
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={direction === 'withdrawal' ? 'مثال: سحب صافي ربح الشهر' : 'مثال: رد سلفة سابقة للخزينة'}
                style={inputStyle}
              />
            </div>

            <Button
              type="button"
              variant="primary"
              disabled={submitMutation.isPending || !(amountNum > 0)}
              onClick={() => submitMutation.mutate()}
              style={{
                backgroundColor: direction === 'withdrawal' ? '#170e5e' : '#15803d',
                color: '#ffffff',
                fontWeight: 700,
                width: '100%',
              }}
            >
              {submitMutation.isPending
                ? 'جاري التسجيل والترحيل...'
                : direction === 'withdrawal'
                  ? 'تسجيل سحب مالك (مدين 3300)'
                  : 'تسجيل إيداع / رد مالك (دائن 3300)'}
            </Button>
          </div>

          {/* Column 2: Recent History Table */}
          <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ fontSize: '12.5px', fontWeight: 800, color: '#0f172a' }}>
              أحدث مسحوبات وإيداعات المالك
            </div>
            <div style={{ height: '275px', minHeight: '275px', maxHeight: '275px', overflowY: 'auto', boxSizing: 'border-box' }} className="thin-scrollbar">
              {drawingsQuery.isLoading ? (
                <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b', fontSize: '12.5px' }}>
                  جاري تحميل السجل...
                </div>
              ) : drawings.length === 0 ? (
                <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#94a3b8', fontSize: '12.5px' }}>
                  لا توجد مسحوبات أو إيداعات مسجلة بعد
                </div>
              ) : (
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                  <thead>
                    <tr style={{ background: '#f8fafc', textAlign: 'right' }}>
                      <th style={{ padding: '7px 8px', color: '#475569', fontWeight: 600 }}>التاريخ</th>
                      <th style={{ padding: '7px 8px', color: '#475569', fontWeight: 600 }}>النوع</th>
                      <th style={{ padding: '7px 8px', color: '#475569', fontWeight: 600 }}>المبلغ</th>
                      <th style={{ padding: '7px 8px', color: '#475569', fontWeight: 600 }}>الحساب</th>
                      <th style={{ padding: '7px 8px', color: '#475569', fontWeight: 600 }}>البيان</th>
                    </tr>
                  </thead>
                  <tbody>
                    {drawings.map((d) => (
                      <tr key={d.id} style={{ borderTop: '1px solid #f1f5f9' }}>
                        <td style={{ padding: '7px 8px', whiteSpace: 'nowrap' }}>{d.date}</td>
                        <td style={{ padding: '7px 8px', whiteSpace: 'nowrap' }}>
                          <span
                            style={{
                              padding: '2px 7px',
                              borderRadius: '999px',
                              fontSize: '11px',
                              fontWeight: 600,
                              background: d.direction === 'withdrawal' ? '#fef3c7' : '#dcfce7',
                              color: d.direction === 'withdrawal' ? '#92400e' : '#166534',
                            }}
                          >
                            {d.direction === 'withdrawal' ? 'سحب مالك' : 'رد / إيداع'}
                          </span>
                        </td>
                        <td style={{ padding: '7px 8px', fontWeight: 700, whiteSpace: 'nowrap' }}>
                          {formatCurrency(d.amount)}
                        </td>
                        <td style={{ padding: '7px 8px' }}>{d.sourceAccountCode} - {d.sourceAccountName}</td>
                        <td style={{ padding: '7px 8px', color: '#475569' }}>{d.note || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      </div>
    </StandardDialog>
  );
}

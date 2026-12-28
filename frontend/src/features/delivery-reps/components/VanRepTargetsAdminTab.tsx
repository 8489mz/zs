import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/shared/ui/button';
import { toast } from '@/shared/components/system-alert';
import { parseDecimalInput } from '@/shared/ui/decimal-input';
import { vanSalesApi, type RepTargetSummary } from '../api/van-sales.api';
import { useStableIdempotencyKey } from '@/shared/hooks/use-stable-idempotency-key';
import { RefreshCwIcon } from '@/shared/components/icons/AppIcons';
import { SetTargetModal } from './van-targets/SetTargetModal';
import { SettleCommissionModal } from './van-targets/SettleCommissionModal';
import { RepTargetsTable } from './van-targets/RepTargetsTable';

function getCurrentMonthString() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

export function VanRepTargetsAdminTab({ autoCommissionEnabled = false }: { autoCommissionEnabled?: boolean }) {
  const { t: __t } = useTranslation();
  const queryClient = useQueryClient();
  const idempotency = useStableIdempotencyKey();
  const [selectedMonth, setSelectedMonth] = useState<string>(getCurrentMonthString());
  const [editingTargetRep, setEditingTargetRep] = useState<RepTargetSummary | null>(null);
  const [targetAmountInput, setTargetAmountInput] = useState<string>('');
  const [collectionTargetInput, setCollectionTargetInput] = useState<string>('');
  const [visitsTargetInput, setVisitsTargetInput] = useState<string>('');
  const [salesCommRateInput, setSalesCommRateInput] = useState<string>('1');
  const [collectionCommRateInput, setCollectionCommRateInput] = useState<string>('0.5');
  const [targetBonusRateInput, setTargetBonusRateInput] = useState<string>('1');
  const [isRefreshing, setIsRefreshing] = useState(false);

  const [settlingCommissionRep, setSettlingCommissionRep] = useState<RepTargetSummary | null>(null);
  const [settleAmountInput, setSettleAmountInput] = useState<string>('');
  const [settlePaymentMethod, setSettlePaymentMethod] = useState<'cash' | 'bank_transfer'>('cash');
  const [settleNotesInput, setSettleNotesInput] = useState<string>('');

  const { data: targets = [], isLoading, refetch } = useQuery<RepTargetSummary[]>({
    queryKey: ['van-admin-rep-targets', selectedMonth],
    queryFn: () => vanSalesApi.listRepTargets(selectedMonth),
  });

  const handleManualRefresh = async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['van-admin-rep-targets'] }),
        refetch(),
      ]);
      await new Promise((r) => setTimeout(r, 450));
      toast.success('تم تحديث مستهدفات وعمولات المناديب بنجاح');
    } catch {
      toast.error('حدث خطأ أثناء تحديث البيانات');
    } finally {
      setIsRefreshing(false);
    }
  };

  const totalTargetAmount = targets.reduce((sum, t) => sum + (t.targetAmount || 0), 0);
  const totalActualSales = targets.reduce((sum, t) => sum + (t.actualSales || 0), 0);
  const overallAchievementRate = totalTargetAmount > 0 ? (totalActualSales / totalTargetAmount) * 100 : 0;
  const achievedRepsCount = targets.filter((t) => t.isTargetAchieved).length;
  const totalCommissionsEarned = targets.reduce((sum, t) => sum + (t.totalCommissionEarned || 0), 0);
  const totalRemainingCommissions = targets.reduce((sum, t) => sum + (t.remainingCommissionPayable || 0), 0);

  const setTargetMutation = useMutation({
    mutationFn: ({
      repId,
      month,
      targetAmount,
      collectionTarget,
      visitsTarget,
      commissionRates,
    }: {
      repId: number;
      month: string;
      targetAmount: number;
      collectionTarget?: number | null;
      visitsTarget?: number | null;
      commissionRates?: { salesCommissionRate?: number; collectionCommissionRate?: number; targetBonusRate?: number };
    }) => vanSalesApi.setRepTarget(repId, month, targetAmount, collectionTarget, visitsTarget, commissionRates),
    onSuccess: () => {
      toast.success('تم حفظ وتحديث مستهدفات ونسب عمولات المندوب بنجاح');
      queryClient.invalidateQueries({ queryKey: ['van-admin-rep-targets'] });
      setEditingTargetRep(null);
      setTargetAmountInput('');
      setCollectionTargetInput('');
      setVisitsTargetInput('');
    },
    onError: (err: any) => toast.error(err?.message || 'فشل حفظ المستهدفات'),
  });

  const settleCommissionMutation = useMutation({
    mutationFn: (payload: { repId: number; month: string; amount: number; paymentMethod: 'cash' | 'bank_transfer'; notes?: string }) =>
      idempotency.run((key) => vanSalesApi.settleRepCommission(payload, key), {
        scope: `van-commission:settle:${payload.repId}:${payload.month}`,
        fingerprint: JSON.stringify(payload),
      }),
    onSuccess: (res) => {
      toast.success(`تم صرف وتسوية عمولة المندوب بقيمة ${Number(res.settledAmount).toFixed(2)} وتسجيل القيد المحاسبي بنجاح!`);
      queryClient.invalidateQueries({ queryKey: ['van-admin-rep-targets'] });
      setSettlingCommissionRep(null);
      setSettleAmountInput('');
      setSettleNotesInput('');
    },
    onError: (err: any) => toast.error(err?.message || 'تعذر صرف عمولة المندوب'),
  });

  const openSetTargetModal = (rep: RepTargetSummary) => {
    setEditingTargetRep(rep);
    // INV-VAN-TARGET-DEFAULTS: prefill 50000/40000/150 when no saved value exists.
    setTargetAmountInput(rep.targetAmount ? String(rep.targetAmount) : '50000');
    setCollectionTargetInput(rep.collectionTarget ? String(rep.collectionTarget) : '40000');
    setVisitsTargetInput(rep.visitsTarget ? String(rep.visitsTarget) : '150');
    setSalesCommRateInput(rep.salesCommissionRate !== undefined ? String(rep.salesCommissionRate) : '1');
    setCollectionCommRateInput(rep.collectionCommissionRate !== undefined ? String(rep.collectionCommissionRate) : '0.5');
    setTargetBonusRateInput(rep.targetBonusRate !== undefined ? String(rep.targetBonusRate) : '1');
  };

  const openSettleCommissionModal = (rep: RepTargetSummary) => {
    setSettlingCommissionRep(rep);
    setSettleAmountInput(String(Number(rep.remainingCommissionPayable || 0).toFixed(2)));
    setSettlePaymentMethod('cash');
    setSettleNotesInput('');
  };

  const handleConfirmSettleCommission = () => {
    if (!settlingCommissionRep) return;
    const parsed = parseDecimalInput(settleAmountInput);
    if (!parsed.ok || parsed.value === null || parsed.value <= 0) {
      toast.warning('يرجى إدخال قيمة العمولة المراد صرفها بشكل صحيح');
      return;
    }
    settleCommissionMutation.mutate({
      repId: settlingCommissionRep.repId,
      month: selectedMonth,
      amount: parsed.value,
      paymentMethod: settlePaymentMethod,
      notes: settleNotesInput.trim() || undefined,
    });
  };

  const handleSaveTarget = () => {
    if (!editingTargetRep) return;
    const amountRes = parseDecimalInput(targetAmountInput);
    if (!amountRes.ok || amountRes.value === null || amountRes.value < 0) {
      toast.warning('يرجى إدخال قيمة مستهدف مبيعات صحيحة');
      return;
    }
    const colRes = parseDecimalInput(collectionTargetInput);
    if (!colRes.ok || (colRes.value !== null && colRes.value < 0)) {
      toast.warning('يرجى إدخال قيمة مستهدف تحصيل صحيحة أو تركها فارغة');
      return;
    }
    const visRes = parseDecimalInput(visitsTargetInput);
    if (!visRes.ok || (visRes.value !== null && visRes.value < 0)) {
      toast.warning('يرجى إدخال عدد زيارات صحيح أو تركها فارغة');
      return;
    }
    const salesRateRes = parseDecimalInput(salesCommRateInput);
    const colRateRes = parseDecimalInput(collectionCommRateInput);
    const bonusRateRes = parseDecimalInput(targetBonusRateInput);

    setTargetMutation.mutate({
      repId: editingTargetRep.repId,
      month: selectedMonth,
      targetAmount: amountRes.value,
      collectionTarget: colRes.value,
      visitsTarget: visRes.value !== null ? Math.trunc(visRes.value) : null,
      commissionRates: {
        salesCommissionRate: salesRateRes.ok && salesRateRes.value !== null ? Math.max(0, salesRateRes.value) : 1,
        collectionCommissionRate: colRateRes.ok && colRateRes.value !== null ? Math.max(0, colRateRes.value) : 0.5,
        targetBonusRate: bonusRateRes.ok && bonusRateRes.value !== null ? Math.max(0, bonusRateRes.value) : 1,
      },
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} dir="rtl">
      {/* KPI Cards */}
      <div className="van-hub-kpi-grid-4">
        <div className="van-hub-kpi-card">
          <span className="van-hub-kpi-label" style={{ color: '#4338ca' }}>
            {__t('delivery_reps.van_rep_targets_admin_tab.s0', 'إجمالي مستهدف مبيعات الشهر')}
          </span>
          <span className="van-hub-kpi-value" style={{ color: '#312e81' }}>
            {Math.round(totalTargetAmount).toLocaleString()} <span className="van-hub-kpi-unit" style={{ color: '#6366f1' }}><CurrencySymbol /></span>
          </span>
        </div>

        <div className="van-hub-kpi-card">
          <span className="van-hub-kpi-label" style={{ color: '#16a34a' }}>
            {__t('delivery_reps.van_rep_targets_admin_tab.s1', 'المبيعات الفعلية المحققة حتى الآن')}
          </span>
          <span className="van-hub-kpi-value" style={{ color: '#15803d' }}>
            {totalActualSales % 1 === 0 ? Math.round(totalActualSales).toLocaleString() : totalActualSales.toFixed(2)}{' '}
            <span className="van-hub-kpi-unit" style={{ color: '#16a34a' }}><CurrencySymbol /></span>
          </span>
        </div>

        <div className="van-hub-kpi-card">
          <span className="van-hub-kpi-label" style={{ color: '#0284c7' }}>
            {__t('delivery_reps.van_rep_targets_admin_tab.s2', 'نسبة تحقيق المستهدف العام')}
          </span>
          <span className="van-hub-kpi-value" style={{ color: '#0369a1' }}>
            {overallAchievementRate.toFixed(1)}%{' '}
            <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 600 }}>
              ({achievedRepsCount}/{targets.length} محقق)
            </span>
          </span>
        </div>

        <div className="van-hub-kpi-card">
          <span className="van-hub-kpi-label" style={{ color: '#7c3aed' }}>
            {__t('delivery_reps.van_rep_targets_admin_tab.s4', 'إجمالي العمولات والحوافز المكتسبة')}
          </span>
          <span className="van-hub-kpi-value" style={{ color: '#5b21b6' }}>
            {totalCommissionsEarned.toFixed(2)} <span className="van-hub-kpi-unit" style={{ color: '#7c3aed' }}><CurrencySymbol /></span>
          </span>
          {totalRemainingCommissions > 0 && (
            <span className="van-hub-kpi-sub" style={{ color: '#b45309' }}>
              متبقي للصرف: {totalRemainingCommissions.toFixed(2)} <CurrencySymbol />
            </span>
          )}
        </div>
      </div>

      {/* Control Bar: Month Picker */}
      <div
        style={{
          background: '#ffffff',
          padding: '10px 16px',
          borderRadius: '12px',
          border: '1px solid #e2e8f0',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '10px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <label style={{ fontSize: '12.5px', fontWeight: 700, color: '#334155', whiteSpace: 'nowrap' }}>
            {__t('delivery_reps.van_rep_targets_admin_tab.s6', 'شهر التارجت والمبيعات والعمولات:')}
          </label>
          <input
            type="month"
            value={selectedMonth}
            onChange={(e) => setSelectedMonth(e.target.value)}
            style={{
              width: '170px',
              height: '34px',
              padding: '0 10px',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              fontSize: '12.5px',
              fontWeight: 700,
              color: '#1e293b',
              cursor: 'pointer',
              boxSizing: 'border-box',
              flexShrink: 0,
            }}
          />
          <span style={{ fontSize: '11.5px', color: '#64748b' }}>
            (الحسابات اليومية تستبعد أيام الجمعة والعطلات الرسمية تلقائياً)
          </span>
        </div>

        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexShrink: 0 }}>
          <span className="van-hub-num" style={{ fontSize: '12px', color: '#64748b', fontWeight: 600, whiteSpace: 'nowrap' }}>
            إجمالي المناديب: {targets.length}
          </span>
          <Button
            variant="secondary"
            disabled={isRefreshing}
            style={{ fontSize: '12px', display: 'inline-flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap' }}
            onClick={handleManualRefresh}
          >
            <RefreshCwIcon size={13} className={isRefreshing ? 'spin-animation' : undefined} />
            {isRefreshing ? 'جارٍ التحديث...' : 'تحديث'}
          </Button>
        </div>
      </div>

      <RepTargetsTable
        targets={targets}
        isLoading={isLoading}
        autoCommissionEnabled={autoCommissionEnabled}
        onOpenSetTarget={openSetTargetModal}
        onOpenSettleCommission={openSettleCommissionModal}
      />

      {editingTargetRep && (
        <SetTargetModal
          rep={editingTargetRep}
          selectedMonth={selectedMonth}
          targetAmountInput={targetAmountInput}
          setTargetAmountInput={setTargetAmountInput}
          collectionTargetInput={collectionTargetInput}
          setCollectionTargetInput={setCollectionTargetInput}
          visitsTargetInput={visitsTargetInput}
          setVisitsTargetInput={setVisitsTargetInput}
          salesCommRateInput={salesCommRateInput}
          setSalesCommRateInput={setSalesCommRateInput}
          collectionCommRateInput={collectionCommRateInput}
          setCollectionCommRateInput={setCollectionCommRateInput}
          targetBonusRateInput={targetBonusRateInput}
          setTargetBonusRateInput={setTargetBonusRateInput}
          isSaving={setTargetMutation.isPending}
          onSave={handleSaveTarget}
          onClose={() => setEditingTargetRep(null)}
        />
      )}

      {settlingCommissionRep && (
        <SettleCommissionModal
          rep={settlingCommissionRep}
          selectedMonth={selectedMonth}
          settleAmountInput={settleAmountInput}
          setSettleAmountInput={setSettleAmountInput}
          settlePaymentMethod={settlePaymentMethod}
          setSettlePaymentMethod={setSettlePaymentMethod}
          settleNotesInput={settleNotesInput}
          setSettleNotesInput={setSettleNotesInput}
          isSubmitting={settleCommissionMutation.isPending}
          onConfirm={handleConfirmSettleCommission}
          onClose={() => setSettlingCommissionRep(null)}
        />
      )}
    </div>
  );
}

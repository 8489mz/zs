import {useMutation, useQuery, type QueryClient} from '@tanstack/react-query';
import type { Dispatch, SetStateAction } from 'react';
import { toast } from '@/shared/components/system-alert';
import { useStableIdempotencyKey } from '@/shared/hooks/use-stable-idempotency-key';
import { vanSalesApi, type VanRepFinancialSettlementItem } from '../../api/van-sales.api';
import type { PayrollPushKind } from './ledger-push-payroll-modal';

export function useLedgerMutations(args: {
  queryClient: QueryClient;
  bonusType: 'bonus' | 'commission';
  linkingRep: {
    repId: number;
    repName: string;
    employeeId: number | null;
  } | null;
  setBonusAmount: Dispatch<SetStateAction<string>>;
  setBonusNotes: Dispatch<SetStateAction<string>>;
  setBonusRepId: Dispatch<SetStateAction<string>>;
  setIsAddBonusOpen: Dispatch<SetStateAction<boolean>>;
  setIsPushPayrollOpen: Dispatch<SetStateAction<boolean>>;
  setLinkingRep: Dispatch<
    SetStateAction<{ repId: number; repName: string; employeeId: number | null } | null>
  >;
  setSelectedIds: Dispatch<SetStateAction<number[]>>;
  setSettleModalItem: Dispatch<SetStateAction<VanRepFinancialSettlementItem | null>>;
  setSettleNotes: Dispatch<SetStateAction<string>>;
}) {
  const {
    queryClient,
    bonusType,
    linkingRep,
    setBonusAmount,
    setBonusNotes,
    setBonusRepId,
    setIsAddBonusOpen,
    setIsPushPayrollOpen,
    setLinkingRep,
    setSelectedIds,
    setSettleModalItem,
    setSettleNotes,
  } = args;

  // Mutations
  const idempotency = useStableIdempotencyKey();
  const settleMutation = useMutation({
    mutationFn: ({
      id,
      method,
      notes,
      reason,
      waiverReasonCode,
      evidenceUrl,
      soloOverrideAcknowledged,
    }: {
      id: number;
      method: 'cash' | 'waiver';
      notes?: string;
      reason?: string;
      waiverReasonCode?: string;
      evidenceUrl?: string;
      soloOverrideAcknowledged?: boolean;
    }) =>
      idempotency.run(
        (key) =>
          vanSalesApi.settleRepFinancialItem(
            id,
            { method, notes, reason, waiverReasonCode, evidenceUrl, soloOverrideAcknowledged },
            key,
          ),
        {
          scope: `van-ledger:settle:${id}`,
          fingerprint: JSON.stringify({
            method,
            notes: notes || '',
            reason: reason || '',
            waiverReasonCode: waiverReasonCode || '',
          }),
        },
      ),
    onSuccess: (res) => {
      toast.success(
        res.status === 'settled'
          ? `تم إثبات السداد النقدي بنجاح وحفظ سند القبض #${res.receiptVoucherNo}`
          : 'تم اعتماد الإعفاء الإداري وإغلاق البند بنجاح'
      );
      setSettleModalItem(null);
      setSettleNotes('');
      queryClient.invalidateQueries({ queryKey: ['van-rep-financial-ledger'] });
      queryClient.invalidateQueries({ queryKey: ['van-sales-trips'] });
    },
    onError: (err: any) => {
      toast.error(err?.message || 'فشل إجراء التسوية');
    },
  });

  const pushPayrollMutation = useMutation({
    mutationFn: ({
      settlementIds,
      targetMonth,
    }: {
      settlementIds: number[];
      targetMonth?: string;
      // INV-PAYROLL-PUSH-RESULT-KIND-WORDING: the kind the modal
      // already computed for the dialog — carried in the mutation
      // variables (never sent to the API) so the success toast can
      // word the push by what was actually written. A bonus must
      // never be congratulated as a deduction.
      kind?: PayrollPushKind;
    }) => vanSalesApi.pushRepShortagesToPayroll({ settlementIds, targetMonth }),
    onSuccess: (res, variables) => {
      // INV-VAN-PAYROLL-PUSH-REPORTING: the backend returns per-item
      // results (success + message each) and processedCount counts
      // SUCCESSES only — but this handler toasted success with the
      // count even when it was 0, then closed the modal and cleared
      // the selection, so a failed push (e.g. rep not linked to an HR
      // employee) looked like a success and the supervisor lost the
      // failed items (live trial emad 2026-12-02: 50 EGP bonus,
      // "0 items carried over", bonus still pending). When any item
      // fails, report each failure reason, KEEP the modal open and
      // KEEP the selection so the supervisor can fix and retry; only
      // a fully successful push closes and clears.
      const failures = (res.results || []).filter((r: any) => !r.success);
      if (failures.length > 0) {
        toast.error(
          `تعذر ترحيل ${failures.length} بند: ${failures.map((f: any) => `#${f.id} — ${f.message}`).join('؛ ')}` +
            (res.processedCount > 0 ? ` (تم ترحيل ${res.processedCount} بند بنجاح)` : ''),
        );
        queryClient.invalidateQueries({ queryKey: ['van-rep-financial-ledger'] });
        return;
      }
      const kind = variables?.kind ?? 'deduction';
      toast.success(
        kind === 'allowance'
          ? `تم ترحيل ${res.processedCount} بند بنجاح كمكافأة / عمولة لمسير رواتب شهر ${res.targetMonth}`
          : kind === 'mixed'
            ? `تم ترحيل ${res.processedCount} بند بنجاح (استقطاعات ومكافآت) لمسير رواتب شهر ${res.targetMonth}`
            : `تم ترحيل ${res.processedCount} بند بنجاح كاستقطاع لمسير رواتب شهر ${res.targetMonth}`,
      );
      setIsPushPayrollOpen(false);
      setSelectedIds([]);
      queryClient.invalidateQueries({ queryKey: ['van-rep-financial-ledger'] });
    },
    onError: (err: any) => {
      toast.error(err?.message || 'فشل ترحيل البنود للرواتب');
    },
  });

  const addBonusMutation = useMutation({
    mutationFn: (payload: {
      repId: number;
      entryType: 'bonus' | 'commission';
      amount: number;
      notes: string;
    }) => vanSalesApi.addRepBonusOrCommission(payload),
    onSuccess: (res) => {
      toast.success(`تم قيد ${bonusType === 'bonus' ? 'المكافأة' : 'العمولة'} للمندوب ${res.repName} بنجاح`);
      setIsAddBonusOpen(false);
      setBonusAmount('');
      setBonusNotes('');
      setBonusRepId('');
      queryClient.invalidateQueries({ queryKey: ['van-rep-financial-ledger'] });
    },
    onError: (err: any) => {
      toast.error(err?.message || 'فشل قيد المكافأة');
    },
  });

  const { data: candidateEmployees = [] } = useQuery({
    queryKey: ['van-candidate-hr-employees'],
    queryFn: () => vanSalesApi.getCandidateEmployees(),
    enabled: Boolean(linkingRep),
  });

  const linkRepMutation = useMutation({
    mutationFn: ({ repId, employeeId }: { repId: number; employeeId: number | null }) =>
      vanSalesApi.linkRepToEmployee({ repId, employeeId }),
    onSuccess: () => {
      toast.success('تم تحديث ربط المندوب بالموظف بنجاح');
      setLinkingRep(null);
      queryClient.invalidateQueries({ queryKey: ['van-rep-financial-ledger'] });
      queryClient.invalidateQueries({ queryKey: ['delivery-reps'] });
      queryClient.invalidateQueries({ queryKey: ['delivery-reps-list'] });
    },
    onError: (err: any) => {
      toast.error(err?.message || 'فشل تحديث ربط المندوب بالموظف');
    },
  });

  const autoCreateEmployeeMutation = useMutation({
    mutationFn: (repId: number) => vanSalesApi.autoCreateEmployee({ repId }),
    onSuccess: (res) => {
      toast.success(`تم إنشاء ملف موظف HR جديد (${res.displayName}) وربطه بالمندوب بنجاح!`);
      setLinkingRep(null);
      queryClient.invalidateQueries({ queryKey: ['van-rep-financial-ledger'] });
      queryClient.invalidateQueries({ queryKey: ['delivery-reps'] });
      queryClient.invalidateQueries({ queryKey: ['delivery-reps-list'] });
      queryClient.invalidateQueries({ queryKey: ['van-candidate-hr-employees'] });
    },
    onError: (err: any) => {
      toast.error(err?.message || 'فشل إنشاء ملف موظف HR');
    },
  });

  return {
    settleMutation,
    pushPayrollMutation,
    addBonusMutation,
    candidateEmployees,
    linkRepMutation,
    autoCreateEmployeeMutation,
  };
}

import { useTranslation } from 'react-i18next';
import type { Dispatch, SetStateAction } from 'react';
import { Button } from '@/shared/ui/button';
import { StandardDialog } from '@/shared/components/StandardDialog';
import type { VanRepFinancialSettlementItem } from '../../api/van-sales.api';
import type { useLedgerMutations } from './use-ledger-mutations';

export type PayrollPushKind = 'deduction' | 'allowance' | 'mixed';

/**
 * INV-PAYROLL-MODAL-KIND-WORDING: mirrors the backend push slice
 * (push-rep-shortages-to-payroll.slice.ts) — only cash_shortage /
 * stock_shortage become HR deductions; every other entry type is
 * written as an allowance. The dialog must describe what the push
 * will actually write, so a bonus must never be presented as a
 * deduction. Empty selection keeps the old deduction wording (the
 * pre-fix default); the confirm button is disabled at 0 anyway.
 */
export function getPayrollPushKind(
  items: ReadonlyArray<Pick<VanRepFinancialSettlementItem, 'entryType'>>,
): PayrollPushKind {
  let hasShortage = false;
  let hasAllowance = false;
  for (const item of items) {
    if (item.entryType === 'cash_shortage' || item.entryType === 'stock_shortage') {
      hasShortage = true;
    } else {
      hasAllowance = true;
    }
  }
  if (hasShortage && hasAllowance) return 'mixed';
  if (hasAllowance) return 'allowance';
  return 'deduction';
}

export interface LedgerPushPayrollModalProps {
  isPushPayrollOpen: boolean;
  payrollTargetMonth: string;
  pushPayrollMutation: ReturnType<typeof useLedgerMutations>['pushPayrollMutation'];
  selectedIds: number[];
  selectedItems: ReadonlyArray<Pick<VanRepFinancialSettlementItem, 'id' | 'entryType'>>;
  setIsPushPayrollOpen: Dispatch<SetStateAction<boolean>>;
  setPayrollTargetMonth: Dispatch<SetStateAction<string>>;
}

export function LedgerPushPayrollModal({
  isPushPayrollOpen,
  payrollTargetMonth,
  pushPayrollMutation,
  selectedIds,
  selectedItems,
  setIsPushPayrollOpen,
  setPayrollTargetMonth,
}: LedgerPushPayrollModalProps) {
  const { t } = useTranslation();
  const kind = getPayrollPushKind(selectedItems);
  const title =
    kind === 'allowance'
      ? t('delivery_reps.van_financial_ledger_admin_tab.s114', "ترحيل المكافآت المحددة لمسير الرواتب")
      : kind === 'mixed'
        ? t('delivery_reps.van_financial_ledger_admin_tab.s117', "ترحيل البنود المحددة (استقطاعات ومكافآت) لمسير الرواتب")
        : t('delivery_reps.van_financial_ledger_admin_tab.s97', "ترحيل العجوزات المحددة كاستقطاعات لمسير الرواتب");
  const subtitle =
    kind === 'allowance'
      ? t('delivery_reps.van_financial_ledger_admin_tab.s115', {
          defaultValue: 'تم تحديد {{count}} بند مكافأة / عمولة للصرف مع راتب المندوب',
          count: selectedIds.length,
        })
      : kind === 'mixed'
        ? t('delivery_reps.van_financial_ledger_admin_tab.s118', {
            defaultValue: 'تم تحديد {{count}} بند للتسوية — استقطاعات من راتب المندوب ومكافآت تصرف معه',
            count: selectedIds.length,
          })
        : t('delivery_reps.van_financial_ledger_admin_tab.s113', {
            defaultValue: 'تم تحديد {{count}} بند للتسوية والخصم الرسمي من راتب المندوب',
            count: selectedIds.length,
          });
  const body =
    kind === 'allowance'
      ? t('delivery_reps.van_financial_ledger_admin_tab.s116', "سيتم نقل هذه المكافآت والعمولات مباشرة إلى موديول الرواتب والأجور (HR) كبند مكافأة / عمولة في مسير الشهر المحدد، وبذلك تقفل في كشف حساب المندوب.")
      : kind === 'mixed'
        ? t('delivery_reps.van_financial_ledger_admin_tab.s119', "سيتم نقل العجوزات المحددة إلى موديول الرواتب والأجور (HR) كبنود استقطاع رسمي، والمكافآت والعمولات كبنود مكافأة / عمولة، في مسير الشهر المحدد، وبذلك تقفل في كشف حساب المندوب.")
        : t('delivery_reps.van_financial_ledger_admin_tab.s98', "سيتم نقل هذه العجوزات مباشرة إلى موديول الرواتب والأجور (HR) كبند استقطاع رسمي تحت مسمى (عجز عهدة سيارة توزيع) في مسير الشهر المحدد، وبذلك تقفل في كشف حساب المندوب.");
  return (
    <>
      {isPushPayrollOpen && (
        <StandardDialog
          isOpen={isPushPayrollOpen}
          onClose={() => setIsPushPayrollOpen(false)}
          title={title}
          subtitle={subtitle}
          width="480px"
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }}>
            <div
              style={{
                backgroundColor: '#eef2ff',
                border: '1px solid #c7d2fe',
                borderRadius: '8px',
                padding: '10px 12px',
                fontSize: '12px',
                color: '#3730a3',
                lineHeight: 1.5,
              }}
            >
              {body}
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 800, color: '#0f172a', marginBottom: '4px' }}>
                {t('delivery_reps.van_financial_ledger_admin_tab.s99', "مسير راتب شهر الاستحقاق:")}
              </label>
              <input
                type="month"
                value={payrollTargetMonth}
                onChange={(e) => setPayrollTargetMonth(e.target.value)}
                style={{
                  width: '100%',
                  height: '36px',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  padding: '0 10px',
                  fontSize: '13px',
                  fontWeight: 700,
                  boxSizing: 'border-box',
                }}
              />
            </div>

            <div style={{ display: 'flex', gap: '8px', marginTop: '6px' }}>
              <Button
                variant="primary"
                onClick={() =>
                  pushPayrollMutation.mutate({
                    settlementIds: selectedIds,
                    targetMonth: payrollTargetMonth,
                    kind,
                  })
                }
                disabled={pushPayrollMutation.isPending || selectedIds.length === 0}
                style={{
                  flex: 1,
                  height: '36px',
                  backgroundColor: '#170e5e',
                  fontSize: '12.5px',
                  fontWeight: 800,
                }}
              >
                {pushPayrollMutation.isPending ? t('delivery_reps.van_financial_ledger_admin_tab.s100', "جاري الترحيل...") : t('delivery_reps.van_financial_ledger_admin_tab.s101', "تأكيد الترحيل لمسير الرواتب")}
              </Button>
              <Button
                variant="secondary"
                onClick={() => setIsPushPayrollOpen(false)}
                style={{ height: '36px' }}
              >
                {t('delivery_reps.van_financial_ledger_admin_tab.s102', "إلغاء")}
              </Button>
            </div>
          </div>
        </StandardDialog>
      )}
    </>
  );
}

import { buildSupplierCashSourceOptions, SupplierCashSourceAlert } from '@/shared/components/SupplierCashSourceAlert';
import type { CashPayoutSourceState } from '@/shared/hooks/useCashPayoutSource';
import type { SupplierCashSource } from '@/shared/hooks/useOwnOpenShiftDrawer';
import { CustomSelect } from '@/shared/ui/custom-select';
import { Field } from '@/shared/ui/field';

interface CashPayoutSourceFieldProps {
  source: CashPayoutSourceState;
  amount: number;
  disabled?: boolean;
}

/** Cash source picker plus the drawer warning, for any document paid in cash. */
export function CashPayoutSourceField({ source, amount, disabled = false }: CashPayoutSourceFieldProps) {
  const { cashSource, setCashSource, drawer, canUseMainTreasury, guard } = source;

  return (
    <>
      <Field
        label="مصدر النقدية"
        hint={
          cashSource === 'main_treasury' ? 'يُخصم من الخزينة الرئيسية ولا يؤثر على درج وردية الكاشير' : undefined
        }
      >
        <CustomSelect
          value={cashSource}
          onChange={(value) => setCashSource(value as SupplierCashSource)}
          options={buildSupplierCashSourceOptions({
            hasOpenShift: drawer.hasOpenShift,
            canShowBalance: drawer.canShowBalance,
            availableCash: drawer.availableCash,
            canUseMainTreasury,
          })}
          searchable={false}
          disabled={disabled}
        />
      </Field>
      <SupplierCashSourceAlert
        reason={guard.reason}
        amount={amount}
        availableCash={drawer.availableCash}
        onSwitchToMainTreasury={() => setCashSource('main_treasury')}
        disabled={disabled}
        canUseMainTreasury={canUseMainTreasury}
        canShowBalance={drawer.canShowBalance}
      />
    </>
  );
}

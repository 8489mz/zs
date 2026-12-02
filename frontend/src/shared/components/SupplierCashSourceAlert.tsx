import { AlertTriangleIcon } from '@/shared/components/icons/AppIcons';
import { Button } from '@/shared/ui/button';
import { formatCurrency } from '@/lib/format';
import type { SupplierCashSource } from '@/shared/hooks/useOwnOpenShiftDrawer';

interface SupplierCashSourceAlertProps {
  reason: 'no_open_shift' | 'insufficient_balance' | null;
  amount: number;
  availableCash: number;
  onSwitchToMainTreasury: () => void;
  disabled?: boolean;
  canUseMainTreasury?: boolean;
  canShowBalance?: boolean;
}

export function buildSupplierCashSourceOptions(params: {
  hasOpenShift: boolean;
  canShowBalance: boolean;
  availableCash: number;
  canUseMainTreasury?: boolean;
}): Array<{ value: SupplierCashSource; label: string; disabled?: boolean }> {
  const { hasOpenShift, canShowBalance, availableCash, canUseMainTreasury = canShowBalance } = params;
  const options: Array<{ value: SupplierCashSource; label: string; disabled?: boolean }> = [
    {
      value: 'cash_drawer',
      label: hasOpenShift
        ? canShowBalance
          ? `درج الكاشير (المتاح: ${formatCurrency(availableCash)})`
          : 'درج الكاشير (الوردية المفتوحة)'
        : 'درج الكاشير (لا توجد وردية مفتوحة)',
      disabled: !hasOpenShift,
    },
  ];
  if (canUseMainTreasury) {
    options.push({
      value: 'main_treasury',
      label: 'الخزينة الرئيسية (خارج درج الكاشير)',
    });
  }
  return options;
}

export function SupplierCashSourceAlert({
  reason,
  amount,
  availableCash,
  onSwitchToMainTreasury,
  disabled = false,
  canUseMainTreasury = true,
  canShowBalance = true,
}: SupplierCashSourceAlertProps) {
  if (!reason) return null;

  const isInsufficient = reason === 'insufficient_balance';

  return (
    <div
      role="alert"
      style={{
        gridColumn: '1 / -1',
        background: isInsufficient ? '#fef2f2' : '#fffbeb',
        border: `1px solid ${isInsufficient ? '#fecaca' : '#fde68a'}`,
        borderRadius: '10px',
        padding: '10px 12px',
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: '10px',
        flexWrap: 'wrap',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', flex: '1 1 260px', minWidth: 0 }}>
        <AlertTriangleIcon
          size={16}
          color={isInsufficient ? '#dc2626' : '#d97706'}
          style={{ flexShrink: 0, marginTop: '2px' }}
        />
        <div style={{ fontSize: '12.5px', lineHeight: 1.5, color: isInsufficient ? '#7f1d1d' : '#78350f' }}>
          <div style={{ fontWeight: 700, color: isInsufficient ? '#991b1b' : '#92400e', marginBottom: '2px' }}>
            {isInsufficient
              ? 'رصيد درج الكاشير لا يكفي لتغطية هذا المبلغ'
              : 'لا توجد وردية كاشير مفتوحة للصرف من الدرج'}
          </div>
          <div>
            {isInsufficient
              ? canShowBalance
                ? `المتاح حالياً في الدرج ${formatCurrency(availableCash)} بينما المطلوب صرفه ${formatCurrency(amount)}. لا يُسمح بجعل رصيد الدرج سالباً؛ قم بتغذية الدرج${canUseMainTreasury ? ' أو اصرف من الخزينة الرئيسية' : ''}.`
                : `المبلغ المطلوب (${formatCurrency(amount)}) يتجاوز الرصيد المتاح في درج الوردية. لا يُسمح بجعل رصيد الدرج سالباً؛ قم بتغذية الدرج أولاً.`
              : canUseMainTreasury
                ? 'افتح وردية كاشير أولاً، أو حوّل مصدر النقدية إلى الخزينة الرئيسية.'
                : 'افتح وردية كاشير أولاً قبل تسجيل أي صرف نقدي من الدرج.'}
          </div>
        </div>
      </div>
      {canUseMainTreasury ? (
        <Button
          type="button"
          variant="secondary"
          disabled={disabled}
          onClick={onSwitchToMainTreasury}
          style={{
            fontSize: '12px',
            fontWeight: 600,
            whiteSpace: 'nowrap',
            borderColor: '#170e5e',
            color: '#170e5e',
            background: '#ffffff',
          }}
        >
          التحويل للخزينة الرئيسية
        </Button>
      ) : null}
    </div>
  );
}

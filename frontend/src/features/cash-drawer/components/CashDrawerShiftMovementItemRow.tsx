import { formatCurrency, formatDate } from '@/lib/format';
import { RefreshCwIcon } from '@/shared/components/icons/AppIcons';
import type { ShiftMovementItem } from '@/types/domain';

interface CashDrawerShiftMovementItemRowProps {
  shiftId: string;
  item: ShiftMovementItem;
  isCredit: boolean;
  isFirst: boolean;
  isLast: boolean;
  canReverse: boolean;
  isReversing: boolean;
  onReverseMovement?: (shiftId: string, item: ShiftMovementItem) => void;
}

export function CashDrawerShiftMovementItemRow({
  shiftId,
  item,
  isCredit,
  isFirst,
  isLast,
  canReverse,
  isReversing,
  onReverseMovement,
}: CashDrawerShiftMovementItemRowProps) {
  const showReverseBtn = Boolean(
    canReverse && item.reversible && item.movementTxnId && onReverseMovement,
  );

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '3px',
        borderBottom: !isLast ? '1px solid #f1f5f9' : 'none',
        paddingBottom: !isLast ? '5px' : '2px',
        paddingTop: !isFirst ? '3px' : '0',
      }}
    >
      <div style={{ fontWeight: 600, color: '#1e293b', fontSize: '0.80rem', wordBreak: 'break-word', lineHeight: 1.35 }}>
        {item.note}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '0.72rem' }}>
        <span style={{ color: '#64748b' }}>
          {item.createdAt ? formatDate(item.createdAt) : '—'}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {showReverseBtn ? (
            <button
              type="button"
              disabled={isReversing}
              onClick={(event) => {
                event.stopPropagation();
                onReverseMovement?.(shiftId, item);
              }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                padding: '2px 8px',
                borderRadius: '6px',
                border: '1px solid #fecaca',
                background: '#fef2f2',
                color: '#b91c1c',
                fontSize: '0.72rem',
                fontWeight: 700,
                cursor: isReversing ? 'wait' : 'pointer',
                opacity: isReversing ? 0.65 : 1,
              }}
              title="عكس هذه الحركة بقيد محاسبي عكسي وتصحيح رصيد الدرج المتوقع"
            >
              <RefreshCwIcon size={11} />
              <span>{isReversing ? 'جارٍ العكس...' : 'عكس الحركة'}</span>
            </button>
          ) : null}
          <strong style={{ color: isCredit ? '#16a34a' : '#dc2626', fontSize: '0.84rem' }}>
            {isCredit ? '+' : '-'}{formatCurrency(item.amount)}
          </strong>
        </div>
      </div>
    </div>
  );
}

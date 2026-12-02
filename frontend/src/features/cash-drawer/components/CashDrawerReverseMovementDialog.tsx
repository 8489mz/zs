import { formatCurrency } from '@/lib/format';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import type { ShiftMovementItem } from '@/types/domain';

const MIN_REASON_LENGTH = 5;

export interface CashDrawerReverseMovementDialogProps {
  open: boolean;
  item: ShiftMovementItem | null;
  reason: string;
  onReasonChange: (value: string) => void;
  onConfirm: () => void;
  onClose: () => void;
  isPending: boolean;
}

export function CashDrawerReverseMovementDialog({
  open,
  item,
  reason,
  onReasonChange,
  onConfirm,
  onClose,
  isPending,
}: CashDrawerReverseMovementDialogProps) {
  const trimmedReason = reason.trim();
  const isReasonValid = trimmedReason.length >= MIN_REASON_LENGTH;
  const isOutbound = item?.kind === 'cash_out';

  return (
    <StandardDialog
      open={open && Boolean(item)}
      onClose={isPending ? () => undefined : onClose}
      title="تأكيد عكس حركة درج النقدية"
      subtitle="يُولّد النظام قيداً عكسياً مرآتياً على نفس الحساب الأصلي دون حذف السجل التاريخي ويُوثّق السبب في سجل التدقيق."
      width="min(520px, 94vw)"
      minHeight="auto"
      compact
      footerActions={
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px', width: '100%' }}>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            إلغاء
          </Button>
          <Button variant="danger" onClick={onConfirm} disabled={isPending || !isReasonValid}>
            {isPending ? 'جاري عكس الحركة...' : 'تأكيد العكس'}
          </Button>
        </div>
      }
    >
      {item ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div
            style={{
              padding: '12px 14px',
              borderRadius: '10px',
              background: '#f8fafc',
              border: '1px solid #e2e8f0',
              display: 'grid',
              gridTemplateColumns: '1fr auto',
              gap: '6px 12px',
              alignItems: 'center',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 }}>
              <strong style={{ fontSize: '0.85rem', color: '#0f172a' }}>{item.kindLabel}</strong>
              {item.note ? (
                <span style={{ fontSize: '0.78rem', color: '#475569', wordBreak: 'break-word' }}>{item.note}</span>
              ) : null}
            </div>
            <strong
              style={{
                fontSize: '0.95rem',
                color: isOutbound ? '#b91c1c' : '#0f766e',
                whiteSpace: 'nowrap',
              }}
            >
              {isOutbound ? '-' : '+'}
              {formatCurrency(item.amount)}
            </strong>
          </div>

          <div
            style={{
              padding: '10px 12px',
              borderRadius: '10px',
              background: '#fffbeb',
              border: '1px solid #fde68a',
              fontSize: '0.8rem',
              lineHeight: 1.55,
              color: '#92400e',
            }}
          >
            {isOutbound
              ? 'سيُرحّل النظام قيداً عكسياً يعيد هذا المبلغ إلى رصيد الدرج المتوقع فوراً ويلغي أثر السحب على نفس الحساب الأصلي.'
              : 'سيُرحّل النظام قيداً عكسياً يخصم هذا المبلغ من رصيد الدرج المتوقع فوراً ويلغي أثر الإيداع/التغذية على نفس الحساب الأصلي.'}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label htmlFor="cash-drawer-reverse-reason" style={{ fontSize: '0.82rem', fontWeight: 700, color: '#0f172a' }}>
              سبب عكس الحركة *
            </label>
            <textarea
              id="cash-drawer-reverse-reason"
              rows={3}
              maxLength={500}
              value={reason}
              onChange={(event) => onReasonChange(event.target.value)}
              disabled={isPending}
              placeholder="مثال: مصروف تم تسجيله بالخطأ من حركة الدرج وسيُعاد تسجيله من شاشة المصروفات"
              style={{
                width: '100%',
                boxSizing: 'border-box',
                padding: '9px 11px',
                borderRadius: '8px',
                border: `1px solid ${trimmedReason.length > 0 && !isReasonValid ? '#fca5a5' : '#cbd5e1'}`,
                fontSize: '0.83rem',
                lineHeight: 1.5,
                color: '#0f172a',
                background: '#ffffff',
                resize: 'vertical',
              }}
            />
            <span
              style={{
                fontSize: '0.74rem',
                color: trimmedReason.length > 0 && !isReasonValid ? '#b91c1c' : '#64748b',
              }}
            >
              {isReasonValid
                ? 'سيُحفظ السبب في القيد العكسي وسجل التدقيق الدائم.'
                : `مطلوب كتابة سبب لا يقل عن ${MIN_REASON_LENGTH} أحرف (${trimmedReason.length}/${MIN_REASON_LENGTH}).`}
            </span>
          </div>
        </div>
      ) : null}
    </StandardDialog>
  );
}

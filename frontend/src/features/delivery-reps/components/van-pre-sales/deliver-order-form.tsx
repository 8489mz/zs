import { DecimalInput, DecimalTextInput, parseDecimalInput } from '@/shared/ui/decimal-input';
import React, { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { systemConfirm, toast } from '@/shared/components/system-alert';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { Button } from '@/shared/ui/button';
import { vanSalesApi, type PreSalesOrderRecord } from '../../api/van-sales.api';

type DoorPaymentMethod = 'cash' | 'card' | 'instapay' | 'wallet' | 'credit';

const PAYMENT_OPTIONS: Array<{ value: DoorPaymentMethod; label: string }> = [
  { value: 'cash', label: 'كاش' },
  { value: 'instapay', label: 'إنستاباي' },
  { value: 'wallet', label: 'محفظة' },
  { value: 'card', label: 'بطاقة' },
  { value: 'credit', label: 'آجل على الحساب' },
];

/**
 * Door delivery for a loaded pre-sale order: per line the rep sets
 * what was actually delivered (rejected = ordered - delivered),
 * picks the tender, and confirms the paid amount. The backend
 * (deliverPreSalesOrder) posts the sale and settles the outcome;
 * this form only collects it. Feature stays locked by default —
 * the button that opens this renders only for loaded orders, which
 * cannot exist while Pre-Sales is disabled.
 */
export const DeliverOrderForm: React.FC<{
  order: PreSalesOrderRecord;
  onDone: () => void;
}> = ({ order, onDone }) => {
  const queryClient = useQueryClient();
  const items = order.items || [];
  const [delivered, setDelivered] = useState<Record<number, number>>(() =>
    Object.fromEntries(items.map((it) => [it.id, Number(it.quantity || 0)])),
  );
  const [paymentMethod, setPaymentMethod] = useState<DoorPaymentMethod>(
    order.paymentTerms === 'credit' ? 'credit' : 'cash',
  );
  const [paidAmount, setPaidAmount] = useState<string>('');

  const deliveredTotal = useMemo(
    () =>
      items.reduce(
        (sum, it) => sum + Math.max(0, Number(delivered[it.id] ?? it.quantity) || 0) * Number(it.unitPrice || 0),
        0,
      ),
    [items, delivered],
  );
  // Credit tender defaults paid to 0 (all on account); cash-like
  // tenders default to the delivered total. Typing overrides either.
  const parsedPaid = parseDecimalInput(paidAmount);
  const effectivePaid = paidAmount === '' ? (paymentMethod === 'credit' ? 0 : deliveredTotal) : parsedPaid.ok && parsedPaid.value != null ? parsedPaid.value : NaN;
  const paidInvalid = !Number.isFinite(effectivePaid) || effectivePaid < 0 || effectivePaid > deliveredTotal + 0.0001;
  const allRejected = items.length > 0 && items.every((it) => Number(delivered[it.id] ?? it.quantity) <= 0);

  const deliverMutation = useMutation({
    mutationFn: () =>
      vanSalesApi.deliverPreSalesOrder(order.id, {
        paymentMethod,
        paidAmount: effectivePaid,
        items: items.map((it) => {
          const deliveredQty = Math.min(
            Number(it.quantity || 0),
            Math.max(0, Number(delivered[it.id] ?? it.quantity) || 0),
          );
          return {
            salesOrderItemId: it.id,
            productId: it.productId,
            deliveredQty,
            rejectedQty: Number((Number(it.quantity || 0) - deliveredQty).toFixed(4)),
          };
        }),
      }),
    onSuccess: (res) => {
      toast.success(
        res.docNo
          ? `تم التسليم وإصدار فاتورة ${res.docNo} بمبلغ ${Number(res.deliveredTotal).toFixed(2)}`
          : 'تم تسجيل رفض العميل عند الباب',
      );
      queryClient.invalidateQueries({ queryKey: ['van-presales-my-orders'] });
      onDone();
    },
    onError: (err: any) => {
      toast.error(err?.message || 'تعذر تسليم الطلبية');
    },
  });

  return (
    <div
      style={{
        borderTop: '1px dashed #c7d2fe',
        paddingTop: '8px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
      }}
    >
      <span style={{ fontSize: '12px', fontWeight: 800, color: '#170e5e' }}>
        تسليم عند باب العميل — عدّل المسلم فعليًا لكل صنف
      </span>
      {items.map((it) => {
        const qty = Number(it.quantity || 0);
        const value = delivered[it.id] ?? qty;
        return (
          <div
            key={it.id}
            style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '12px' }}
          >
            <span style={{ flex: 1, minWidth: 0 }}>
              <strong style={{ color: '#0f172a' }}>{it.productName}</strong>
              <span style={{ color: '#64748b' }}>
                {' '}
                · المطلوب {qty} {it.unitName} × {Number(it.unitPrice).toFixed(2)}
              </span>
              {value < qty && (
                <span style={{ color: '#b91c1c', fontWeight: 700 }}> · مرفوض {Number((qty - value).toFixed(4))}</span>
              )}
            </span>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                flexShrink: 0,
              }}
            >
              <button
                type="button"
                aria-label="زيادة المسلم"
                onClick={() =>
                  setDelivered((d) => ({
                    ...d,
                    [it.id]: Math.min(qty, value + 1),
                  }))
                }
                style={{ width: '28px', height: '28px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#f8fafc', fontWeight: 800 }}
              >
                +
              </button>
              <DecimalInput
                aria-label="الكمية المسلمة"
                showErrorMessage={false}
                value={value}
                onValueChange={(rawVal) =>
                  setDelivered((d) => ({
                    ...d,
                    [it.id]: Math.min(qty, Math.max(0, rawVal)),
                  }))
                }
                style={{ width: '54px', height: '28px', textAlign: 'center', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 800 }}
              />
              <button
                type="button"
                aria-label="تقليل المسلم"
                onClick={() =>
                  setDelivered((d) => ({
                    ...d,
                    [it.id]: Math.max(0, value - 1),
                  }))
                }
                style={{ width: '28px', height: '28px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#f8fafc', fontWeight: 800 }}
              >
                −
              </button>
            </span>
          </div>
        );
      })}

      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
        {PAYMENT_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            onClick={() => setPaymentMethod(opt.value)}
            style={{
              padding: '5px 10px',
              borderRadius: '999px',
              fontSize: '11.5px',
              fontWeight: 800,
              border: paymentMethod === opt.value ? '1px solid #170e5e' : '1px solid #cbd5e1',
              background: paymentMethod === opt.value ? '#170e5e' : '#ffffff',
              color: paymentMethod === opt.value ? '#ffffff' : '#334155',
            }}
          >
            {opt.label}
          </button>
        ))}
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '12px' }}>
        <span>
          إجمالي المسلم:{' '}
          <strong style={{ color: '#059669', whiteSpace: 'nowrap' }}>
            {deliveredTotal.toFixed(2)} <CurrencySymbol />
          </strong>
        </span>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
          المدفوع
          <DecimalTextInput
            aria-label="المدفوع"
            value={paidAmount}
            placeholder={paymentMethod === 'credit' ? '0.00' : deliveredTotal.toFixed(2)}
            onValueChange={setPaidAmount}
            style={{ width: '90px', height: '30px', textAlign: 'center', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 800 }}
          />
        </label>
      </div>

      {paidInvalid && (
        <span style={{ fontSize: '11.5px', fontWeight: 800, color: '#b91c1c' }}>
          يجب أن يكون المدفوع بين صفر وإجمالي المُسلَّم ({deliveredTotal.toFixed(2)})
        </span>
      )}
      <Button
        onClick={async () => {
          if (paidInvalid) {
            toast.error('المبلغ المدفوع غير صالح؛ يجب أن يكون بين صفر وإجمالي المُسلَّم');
            return;
          }
          if (allRejected) {
            const ok = await systemConfirm({
              title: 'رفض الطلبية بالكامل عند التسليم',
              message: 'كمية جميع الأصناف المُسلَّمة صفر، ما يعني رفض العميل للطلبية بالكامل. هل تريد المتابعة؟',
              confirmText: 'نعم، رفض كامل',
              cancelText: 'إلغاء',
              variant: 'danger',
            });
            if (!ok) return;
          }
          deliverMutation.mutate();
        }}
        disabled={deliverMutation.isPending || paidInvalid}
        style={{ height: '36px', fontSize: '12.5px', fontWeight: 800 }}
      >
        {deliverMutation.isPending ? 'جاري التسليم...' : 'تأكيد التسليم وإصدار الفاتورة'}
      </Button>
    </div>
  );
};

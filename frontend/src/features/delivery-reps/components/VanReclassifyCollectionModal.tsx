import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { CustomSelect } from '@/shared/ui/custom-select';
import { Button } from '@/shared/ui/button';
import { toast } from '@/shared/components/system-alert';
import { getGlobalCurrencySymbol } from '@/lib/currencies';
import { useAuthStore } from '@/stores/auth-store';
import { vanSalesApi } from '../api/van-sales.api';
import type { VanReversibleCollection } from '../api/van-sales/van-sales-types-b';

type ReclassifyChannel = 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer';

const CHANNEL_OPTIONS: Array<{ value: ReclassifyChannel; label: string }> = [
  { value: 'cash', label: 'نقدي (كاش)' },
  { value: 'instapay', label: 'إنستاباي (InstaPay)' },
  { value: 'vodafone_cash', label: 'محفظة إلكترونية (فودافون كاش)' },
  { value: 'bank_transfer', label: 'تحويل بنكي' },
];

function channelLabel(ch: string | undefined): string {
  const normalized = String(ch || 'cash').toLowerCase();
  return CHANNEL_OPTIONS.find((o) => o.value === normalized)?.label || normalized;
}

interface Props {
  collection: VanReversibleCollection | null;
  onClose: () => void;
}

export function VanReclassifyCollectionModal({ collection, onClose }: Props) {
  const queryClient = useQueryClient();
  const userRole = useAuthStore((s) => s.user?.role || '');
  const isAdmin = userRole === 'admin' || userRole === 'super_admin';

  const currentChannel = String(collection?.channel || 'cash').toLowerCase();
  const [newChannel, setNewChannel] = useState<ReclassifyChannel>('instapay');
  const [transferReference, setTransferReference] = useState('');
  const [reason, setReason] = useState('');
  const [supervisorPassword, setSupervisorPassword] = useState('');

  useEffect(() => {
    if (!collection) return;
    const cur = String(collection.channel || 'cash').toLowerCase();
    setNewChannel(cur === 'cash' ? 'instapay' : 'cash');
    setTransferReference('');
    setReason('');
    setSupervisorPassword('');
  }, [collection]);

  const mutation = useMutation({
    mutationFn: () => {
      if (!collection) throw new Error('اختر الدفعة أولاً');
      if (newChannel === currentChannel) throw new Error('اختر قناة مختلفة عن القناة الحالية');
      if (reason.trim().length < 3) throw new Error('سبب التعديل إجباري');
      if (!isAdmin && !supervisorPassword.trim()) throw new Error('أدخل كلمة مرور المشرف');
      return vanSalesApi.reclassifyFieldCollectionChannel(collection.id, {
        newChannel,
        reason: reason.trim(),
        transferReference: newChannel !== 'cash' && transferReference.trim() ? transferReference.trim() : undefined,
        supervisorPassword: supervisorPassword.trim() || undefined,
      });
    },
    onSuccess: () => {
      toast.success('تم تعديل قناة التحصيل بنجاح مع ترحيل قيد إعادة التصنيف دون المساس برصيد العميل.');
      queryClient.invalidateQueries({ queryKey: ['van-admin-reversals'] });
      queryClient.invalidateQueries({ queryKey: ['van-sales-admin-trips'] });
      onClose();
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : 'تعذر تعديل قناة التحصيل'),
  });

  const inputStyle: React.CSSProperties = {
    height: '36px',
    border: '1px solid #cbd5e1',
    borderRadius: '8px',
    padding: '0 10px',
    fontSize: '12.5px',
    backgroundColor: '#ffffff',
    boxSizing: 'border-box',
    width: '100%',
  };

  return (
    <StandardDialog
      open={Boolean(collection)}
      onClose={onClose}
      compact
      maxWidth="520px"
      title="تعديل قناة التحصيل (قبل التصفية)"
      subtitle="إعادة تصنيف القناة محاسبياً دون عكس الدفعة أو تلويث كشف حساب العميل"
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', width: '100%' }} dir="rtl">
          <Button type="button" variant="secondary" onClick={onClose} disabled={mutation.isPending}>
            إلغاء
          </Button>
          <Button
            type="button"
            variant="primary"
            style={{ backgroundColor: '#170e5e', color: '#ffffff' }}
            disabled={
              mutation.isPending ||
              newChannel === currentChannel ||
              reason.trim().length < 3 ||
              (!isAdmin && !supervisorPassword.trim())
            }
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending ? 'جاري التعديل...' : 'تأكيد تغيير القناة'}
          </Button>
        </div>
      }
    >
      {collection && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }} dir="rtl">
          <div
            style={{
              background: '#f8fafc',
              border: '1px solid #e2e8f0',
              borderRadius: '8px',
              padding: '9px 12px',
              fontSize: '12.5px',
              color: '#0f172a',
            }}
          >
            <div>
              <strong>إيصال {collection.receiptNo}</strong> — {collection.amount.toFixed(2)} {getGlobalCurrencySymbol()}
            </div>
            <div style={{ color: '#475569', marginTop: '3px', fontSize: '12px' }}>
              العميل: {collection.customerName} • المندوب: {collection.repName} • القناة الحالية:{' '}
              <strong>{channelLabel(currentChannel)}</strong>
            </div>
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
              القناة الصحيحة
            </label>
            <CustomSelect
              value={newChannel}
              onChange={(val) => setNewChannel(val as ReclassifyChannel)}
              options={CHANNEL_OPTIONS.filter((o) => o.value !== currentChannel)}
            />
          </div>

          {newChannel !== 'cash' && (
            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                رقم مرجع التحويل (اختياري)
              </label>
              <input
                value={transferReference}
                onChange={(e) => setTransferReference(e.target.value)}
                placeholder="مثال: رقم عملية إنستاباي أو المحفظة"
                style={inputStyle}
              />
            </div>
          )}

          <div>
            <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
              سبب التعديل (إجباري)
            </label>
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="مثال: المندوب سجله كاش بالخطأ والتحويل وصل إنستاباي"
              style={inputStyle}
            />
          </div>

          {!isAdmin && (
            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                كلمة مرور المشرف
              </label>
              <input
                type="password"
                autoComplete="new-password"
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                value={supervisorPassword}
                onChange={(e) => setSupervisorPassword(e.target.value)}
                style={inputStyle}
              />
            </div>
          )}
        </div>
      )}
    </StandardDialog>
  );
}

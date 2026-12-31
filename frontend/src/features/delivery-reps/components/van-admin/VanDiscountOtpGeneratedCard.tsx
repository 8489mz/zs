import { CheckIcon, ClockIcon, CopyIcon } from '@/shared/components/icons/AppIcons';
import type { VanDiscountOtpListItem } from '../../api/van-sales.api';

export interface GeneratedOtpState {
  id: number;
  code: string;
  repName: string | null;
  ttlMinutes: number;
  expiresAt: string;
}

export interface VanDiscountOtpGeneratedCardProps {
  generatedOtp: GeneratedOtpState;
  liveItem: VanDiscountOtpListItem | null;
  copiedCode: boolean;
  onCopyCode: () => void;
  onInspectDetails: (id: number) => void;
}

const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, monospace';

function formatOtpCode(code: string): string {
  const clean = String(code || '').replace(/\s+/g, '');
  return clean.length === 6 ? `${clean.slice(0, 3)} ${clean.slice(3)}` : clean;
}

function formatShortTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' });
}

export function VanDiscountOtpGeneratedCard({
  generatedOtp,
  liveItem,
  copiedCode,
  onCopyCode,
  onInspectDetails,
}: VanDiscountOtpGeneratedCardProps) {
  if (liveItem?.status === 'consumed') {
    const sale = liveItem.saleDetails;
    return (
      <div
        data-testid="generated-discount-otp-consumed"
        style={{ backgroundColor: '#f0fdf4', border: '1.5px solid #16a34a', borderRadius: '10px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '6px', textAlign: 'center' }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '5px', fontSize: '12.5px', fontWeight: 800, color: '#166534' }}>
          <CheckIcon size={15} color="#166534" />
          <span>تم استخدام الكود بنجاح</span>
        </div>
        <div style={{ fontSize: '12px', color: '#1e293b', fontWeight: 700 }}>
          فاتورة {liveItem.consumedDocNo || '—'}
          {sale?.customerName ? ` • ${sale.customerName}` : ''}
        </div>
        {sale && sale.totalDiscount > 0 && (
          <div style={{ fontSize: '11.5px', color: '#92400e', fontWeight: 700 }}>
            الخصم الممنوح: {sale.repDiscountPercent}% ({sale.repDiscount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ج.م)
          </div>
        )}
        <button
          type="button"
          onClick={() => onInspectDetails(liveItem.id)}
          style={{ alignSelf: 'center', padding: '4px 12px', borderRadius: '7px', border: '1px solid #86efac', backgroundColor: '#ffffff', color: '#166534', fontSize: '11.5px', fontWeight: 700, cursor: 'pointer' }}
        >
          عرض تفاصيل الأصناف والخصم
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="generated-discount-otp-box"
      style={{ backgroundColor: '#ffffff', border: '1.5px solid #170e5e', borderRadius: '10px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '6px', textAlign: 'center' }}
    >
      <div style={{ fontSize: '11.5px', fontWeight: 700, color: '#475569' }}>
        كود الموافقة الصالح لمرة واحدة {generatedOtp.repName ? `— للمندوب ${generatedOtp.repName}` : '(لأي مندوب)'}
      </div>
      <div dir="ltr" style={{ fontSize: '26px', fontWeight: 800, letterSpacing: '4px', color: '#170e5e', fontFamily: MONO_FONT }}>
        {formatOtpCode(generatedOtp.code)}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' }}>
        <button
          type="button"
          onClick={onCopyCode}
          style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '5px 12px', borderRadius: '7px', border: '1px solid #cbd5e1', backgroundColor: '#f8fafc', color: '#0f172a', fontSize: '12px', fontWeight: 700, cursor: 'pointer' }}
        >
          {copiedCode ? <CheckIcon size={14} color="#166534" /> : <CopyIcon size={14} color="#170e5e" />}
          {copiedCode ? 'تم النسخ' : 'نسخ الكود'}
        </button>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', color: '#64748b', fontWeight: 600 }}>
          <ClockIcon size={13} color="#64748b" />
          ينتهي {formatShortTime(generatedOtp.expiresAt)}
        </span>
      </div>
      <div style={{ fontSize: '11px', color: '#64748b' }}>
        الحالة تتحدث تلقائياً كل 5 ثوانٍ فور استخدام المندوب للكود على فاتورة واحدة فقط.
      </div>
    </div>
  );
}

import { AlertTriangleIcon } from '@/shared/components/icons/AppIcons';

export interface VanCheckoutGateAlertProps {
  isCreditExceeded: boolean;
  isDiscountAboveCap?: boolean;
  discountCapPercent?: number;
  combinedDiscountPercent?: number;
  hasBonusItems: boolean;
  hasActiveBogoPromotion?: boolean;
  isGeofenceWarning: boolean;
  geofenceDistance: number | null;
}

/**
 * Owner decision 2026-12-23: no supervisor PIN anywhere in van
 * selling. This box only explains the gate that will stop the sale
 * (discount above cap, credit over ceiling, bonus outside BOGO) or
 * warn-and-log (geofence) — there is no PIN field to enter.
 */
export function VanCheckoutGateAlert({
  isCreditExceeded,
  isDiscountAboveCap = false,
  discountCapPercent = 5,
  combinedDiscountPercent,
  hasBonusItems,
  hasActiveBogoPromotion = false,
  isGeofenceWarning,
  geofenceDistance,
}: VanCheckoutGateAlertProps) {
  const lines: string[] = [];
  if (isDiscountAboveCap) {
    lines.push(
      `الخصم (${(combinedDiscountPercent ?? 0).toFixed(2)}%) عدى الحد المسموح للمندوب (${discountCapPercent}%) — قلّل الخصم عشان الفاتورة تعدي.`,
    );
  }
  if (isCreditExceeded) {
    lines.push('العميل عدى سقف الائتمان — البيع الآجل مقفول. ارجع للشركة أو حصّل منه الأول، أو بيع نقدي.');
  }
  if (hasBonusItems && !hasActiveBogoPromotion) {
    lines.push('البونص المجاني مسموح بس ضمن عرض BOGO مفعّل من الإدارة.');
  }
  if (isGeofenceWarning) {
    lines.push(`تحذير: موقعك يبعد (${geofenceDistance}م) عن دكان العميل — البيع هيتم والمسافة هتتسجل.`);
  }
  if (lines.length === 0) return null;

  return (
    <div
      style={{
        backgroundColor: '#fff7ed',
        border: '1px solid #fdba74',
        borderRadius: '7px',
        padding: '8px 10px',
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
      }}
    >
      {lines.map((line) => (
        <div
          key={line}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '5px',
            color: '#c2410c',
            fontWeight: 800,
            fontSize: '11.5px',
          }}
        >
          <AlertTriangleIcon size={14} color="#ea580c" />
          <span>{line}</span>
        </div>
      ))}
    </div>
  );
}

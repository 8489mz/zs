import { AlertTriangleIcon } from '@/shared/components/icons/AppIcons';

export interface VanCheckoutGateAlertProps {
  isCreditExceeded: boolean;
  isDiscountAboveCap?: boolean;
  // Smart-discount cost floor: a line discount pushed a net below
  // the item's allowed limit (cost is never named to the rep).
  isDiscountBelowItemLimit?: boolean;
  discountCapPercent?: number;
  combinedDiscountPercent?: number;
  hasBonusItems: boolean;
  hasActiveBogoPromotion?: boolean;
  isGeofenceWarning: boolean;
  geofenceDistance: number | null;
}

/**
 * Owner decisions 2026-12-23/24: no supervisor PIN in van selling
 * EXCEPT the smart-discount gate — a discount above the tenant cap
 * % or below an item's allowed limit stops with two options (enter
 * the supervisor code, given by phone, or reduce the discount; the
 * PIN field itself renders in the modal under this box). Credit
 * over ceiling and bonus outside BOGO stay hard blocks; geofence
 * warns and logs.
 */
export function VanCheckoutGateAlert({
  isCreditExceeded,
  isDiscountAboveCap = false,
  isDiscountBelowItemLimit = false,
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
      `الخصم (${(combinedDiscountPercent ?? 0).toFixed(2)}%) عدى الحد المسموح للمندوب (${discountCapPercent}%) — يا تدخّل كود المشرف يا تقلّل الخصم عشان الفاتورة تعدي.`,
    );
  }
  if (isDiscountBelowItemLimit) {
    lines.push(
      'الخصم عدى الحد المسموح لصنف في الفاتورة — يا تدخّل كود المشرف يا تقلّل الخصم عشان الفاتورة تعدي.',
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

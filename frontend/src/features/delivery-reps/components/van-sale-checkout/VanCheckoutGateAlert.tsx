import { AlertTriangleIcon } from '@/shared/components/icons/AppIcons';

export interface VanCheckoutGateAlertProps {
  isCreditExceeded: boolean;
  isDiscountAboveCap?: boolean;
  // Smart-discount cost floor: a line discount pushed a net below
  // the item's allowed limit (cost is never named to the rep).
  isDiscountBelowItemLimit?: boolean;
  discountCapPercent?: number;
  combinedDiscountPercent?: number;
  // The cap binds per line AND combined: when one line fired the
  // gate while the combined percent stayed under the cap, the
  // alert names that line instead of claiming the combined
  // percent exceeded the cap (INV-VAN-DISCOUNT-CAP-MESSAGE-NAMES-LINE).
  aboveCapLine?: { name: string; percent: number; maxAllowedAmount?: number } | null;
  combinedMaxAllowedAmount?: number;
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
  aboveCapLine = null,
  combinedMaxAllowedAmount,
  hasBonusItems,
  hasActiveBogoPromotion = false,
  isGeofenceWarning,
  geofenceDistance,
}: VanCheckoutGateAlertProps) {
  const lines: string[] = [];
  if (isDiscountAboveCap) {
    lines.push(
      aboveCapLine
        ? `تجاوز الخصم على الصنف «${aboveCapLine.name}» (${aboveCapLine.percent.toFixed(2)}%) الحد المسموح للمندوب (${discountCapPercent}%)${aboveCapLine.maxAllowedAmount != null ? ` — الحد الأقصى للصنف ${aboveCapLine.maxAllowedAmount.toFixed(2)} ج.م` : ''}. يرجى تخفيض الخصم أو إدخال رمز المشرف أو رفع سقف الخصم من الإعدادات.`
        : `تجاوز الخصم (${(combinedDiscountPercent ?? 0).toFixed(2)}%) الحد المسموح للمندوب (${discountCapPercent}%)${combinedMaxAllowedAmount != null ? ` — الحد الأقصى للفاتورة ${combinedMaxAllowedAmount.toFixed(2)} ج.م` : ''}. يرجى تخفيض الخصم أو إدخال رمز المشرف أو رفع سقف الخصم من الإعدادات.`,
    );
  }
  if (isDiscountBelowItemLimit) {
    lines.push(
      'تجاوز الخصم الحد المسموح لأحد أصناف الفاتورة — يرجى إدخال رمز المشرف أو تخفيض الخصم.',
    );
  }
  if (isCreditExceeded) {
    lines.push('تجاوز العميل حد الائتمان المسموح — البيع الآجل غير متاح حالياً، يرجى التحصيل أولاً أو البيع نقداً.');
  }
  if (hasBonusItems && !hasActiveBogoPromotion) {
    lines.push('البونص المجاني متاح فقط ضمن عروض BOGO المفعلة من الإدارة.');
  }
  if (isGeofenceWarning) {
    lines.push(`تنبيه: موقعك الحالي يبعد (${geofenceDistance} م) عن موقع العميل — سيستمر البيع مع تسجيل المسافة.`);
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

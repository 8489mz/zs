import type { Dispatch, SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import { AlertTriangleIcon } from '@/shared/components/icons/AppIcons';

export interface VanCheckoutPinAlertProps {
  isCreditExceeded: boolean;
  isCardPayment: boolean;
  isElectronicWalletPayment?: boolean;
  isDiscountAboveCap?: boolean;
  discountCapPercent?: number;
  manualOverrideOpen?: boolean;
  onToggleManualOverride?: () => void;
  hasBonusItems: boolean;
  isGeofenceBlocked: boolean;
  geofenceDistance: number | null;
  t: TFunction;
  supervisorPin: string;
  setSupervisorPin: Dispatch<SetStateAction<string>>;
  supervisorReason: string;
  setSupervisorReason: Dispatch<SetStateAction<string>>;
}

export function VanCheckoutPinAlert({
  isCreditExceeded,
  isCardPayment,
  isElectronicWalletPayment = false,
  isDiscountAboveCap = false,
  discountCapPercent = 5,
  manualOverrideOpen = false,
  onToggleManualOverride,
  hasBonusItems,
  isGeofenceBlocked,
  geofenceDistance,
  t,
  supervisorPin,
  setSupervisorPin,
  supervisorReason,
  setSupervisorReason,
}: VanCheckoutPinAlertProps) {
  // INV-VAN-REP-SELF-SETTLE-NO-PIN (user order 2026-12-03): a credit
  // sale to a new customer no longer requires a supervisor PIN, so it
  // no longer appears in the auto-required reasons below.
  // INV-VAN-CASH-ONLY-CREDIT-GATE-REMOVED (user order 2026-12-03): a
  // registered customer with no credit limit likewise needs no PIN
  // for credit (wholesale: credit is the norm), so the cash-only
  // reason is removed from the auto-required reasons too.
  const isAutoRequired =
    isCreditExceeded ||
    isCardPayment ||
    isElectronicWalletPayment ||
    isDiscountAboveCap ||
    hasBonusItems ||
    isGeofenceBlocked;

  return (
    <>
      {!isAutoRequired && !manualOverrideOpen && onToggleManualOverride && (
        <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
          <button
            type="button"
            onClick={onToggleManualOverride}
            style={{
              background: 'none',
              border: 'none',
              color: '#475569',
              fontSize: '11px',
              fontWeight: 700,
              cursor: 'pointer',
              textDecoration: 'underline',
              padding: '2px 0',
            }}
          >
            + إدخال رمز اعتماد المشرف (PIN) لتجاوز خط السير أو القيود
          </button>
        </div>
      )}

      {/* Supervisor PIN Alert Box if Authorization Needed or Manually Opened */}
      {(isAutoRequired || manualOverrideOpen) && (
        <div
          style={{
            backgroundColor: '#fff7ed',
            border: '1px solid #fdba74',
            borderRadius: '7px',
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '5px', color: '#c2410c', fontWeight: 800, fontSize: '11.5px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
              <AlertTriangleIcon size={14} color="#ea580c" />
              <span>
                {isGeofenceBlocked
                  ? `قفل جغرافي: موقعك يبعد (${geofenceDistance}م) عن دكان العميل`
                  : isCreditExceeded
                  ? `تنبيه: رصيد العميل بعد الفاتورة سيتجاوز الحد المسموح`
                  : isCardPayment
                  ? t('delivery_reps.van_sale_checkout_modal.s54', "اعتماد المشرف ورقم إيصال الشبكة مطلوبان")
                  : isElectronicWalletPayment
                  ? 'اعتماد المشرف مطلوب لتأكيد وصول التحويل الإلكتروني (إنستاباي / محفظة)'
                  : isDiscountAboveCap
                  ? `اعتماد المشرف مطلوب: الخصم يتجاوز الحد المسموح (${discountCapPercent}%)`
                  : hasBonusItems
                  ? t('delivery_reps.van_sale_checkout_modal.s55', "اعتماد المشرف مطلوب لصرف البونص العيني")
                  : 'اعتماد المشرف الاستثنائي (تجاوز خط السير / التعديل)'}
              </span>
            </div>
            {!isAutoRequired && manualOverrideOpen && onToggleManualOverride && (
              <button
                type="button"
                onClick={onToggleManualOverride}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#9a3412',
                  fontSize: '10.5px',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                إخفاء
              </button>
            )}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '130px 1fr', gap: '6px' }}>
            <input
              type="password"
              maxLength={64}
              value={supervisorPin}
              onChange={(e) => setSupervisorPin(e.target.value)}
              placeholder={t('delivery_reps.van_sale_checkout_modal.s56', "PIN أو كلمة مرور المشرف")}
              style={{
                height: '32px',
                borderRadius: '5px',
                border: '1px solid #f97316',
                fontSize: '12px',
                fontWeight: 700,
                textAlign: 'center',
                padding: '0 6px',
                backgroundColor: '#ffffff',
                boxSizing: 'border-box',
              }}
            />
            <input
              type="text"
              value={supervisorReason}
              onChange={(e) => setSupervisorReason(e.target.value)}
              placeholder={isCardPayment ? t('delivery_reps.van_sale_checkout_modal.s57', "رقم إيصال الشبكة") : t('delivery_reps.van_sale_checkout_modal.s58', "سبب الاعتماد")}
              style={{
                height: '32px',
                borderRadius: '5px',
                border: '1px solid #fed7aa',
                fontSize: '11.5px',
                padding: '0 8px',
                backgroundColor: '#ffffff',
                boxSizing: 'border-box',
              }}
            />
          </div>
        </div>
      )}
    </>
  );
}

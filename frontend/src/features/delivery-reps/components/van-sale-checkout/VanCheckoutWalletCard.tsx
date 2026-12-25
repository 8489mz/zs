import type { Dispatch, SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import { SmartphoneIcon } from '@/shared/components/icons/AppIcons';

export interface VanCheckoutWalletCardProps {
  paymentMethod: 'cash' | 'credit' | 'card' | 'instapay' | 'vodafone_cash';
  t: TFunction;
  cartTotal: number;
  setPaymentMethod: Dispatch<SetStateAction<'cash' | 'credit' | 'card' | 'instapay' | 'vodafone_cash'>>;
  setWalletType: Dispatch<SetStateAction<'instapay' | 'vodafone_cash'>>;
  transferReference: string;
  setTransferReference: Dispatch<SetStateAction<string>>;
  setValidationError: Dispatch<SetStateAction<string>>;
}

export function VanCheckoutWalletCard({
  paymentMethod,
  t,
  cartTotal,
  setPaymentMethod,
  setWalletType,
  transferReference,
  setTransferReference,
  setValidationError,
}: VanCheckoutWalletCardProps) {
  return (
    <>
      {/* Card / bank transfer: reference only, no supervisor PIN
          (owner decision 2026-12-23). */}
      {paymentMethod === 'card' && (
        <div
          style={{
            backgroundColor: '#f5f3ff',
            border: '1px solid #ddd6fe',
            borderRadius: '8px',
            padding: '10px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
          }}
        >
          <div>
            <label style={{ fontSize: '11px', fontWeight: 700, color: '#4c1d95', display: 'block', marginBottom: '2px' }}>
              رقم مرجع إيصال الشبكة / الحوالة البنكية (اختياري)
            </label>
            <input
              type="text"
              inputMode="numeric" value={transferReference}
              onChange={(e) => {
                setTransferReference(e.target.value);
                setValidationError('');
              }}
              placeholder="رقم مرجع الإيصال أو الحوالة"
              style={{
                width: '100%',
                height: '32px',
                padding: '0 8px',
                borderRadius: '6px',
                border: '1px solid #c4b5fd',
                fontSize: '12px',
                backgroundColor: '#ffffff',
                boxSizing: 'border-box',
                direction: 'ltr',
                textAlign: 'right',
              }}
            />
          </div>
        </div>
      )}

      {/* InstaPay / Mobile Wallet Details Card - Single-Page Compact */}
      {(paymentMethod === 'instapay' || paymentMethod === 'vodafone_cash') && (
        <div
          style={{
            backgroundColor: '#f5f3ff',
            border: '1px solid #ddd6fe',
            borderRadius: '8px',
            padding: '7px 9px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', flexWrap: 'nowrap' }}>
            <span style={{ fontSize: '11.5px', fontWeight: 800, color: '#5b21b6', display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' }}>
              <SmartphoneIcon size={13} color="#7c3aed" />
              <span>{t('delivery_reps.van_sale_checkout_modal.s28_short', "تحويل لحساب الشركة:")}</span>
            </span>
            <span style={{ fontSize: '14px', fontWeight: 900, color: '#5b21b6', whiteSpace: 'nowrap' }}>
              {cartTotal.toFixed(2)} {t('delivery_reps.van_sale_checkout_modal.s29', "ج.م")}
            </span>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
            <button
              type="button"
              onClick={() => {
                setPaymentMethod('instapay');
                setWalletType('instapay');
              }}
              style={{
                height: '32px',
                borderRadius: '6px',
                border: paymentMethod === 'instapay' ? '2px solid #7c3aed' : '1px solid #c4b5fd',
                backgroundColor: paymentMethod === 'instapay' ? '#ffffff' : '#f5f3ff',
                color: paymentMethod === 'instapay' ? '#6d28d9' : '#6b21a8',
                fontSize: '11.5px',
                fontWeight: 800,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              {t('delivery_reps.van_sale_checkout_modal.s30_short', "إنستاباي")}
            </button>

            <button
              type="button"
              onClick={() => {
                setPaymentMethod('vodafone_cash');
                setWalletType('vodafone_cash');
              }}
              style={{
                height: '32px',
                borderRadius: '6px',
                border: paymentMethod === 'vodafone_cash' ? '2px solid #e11d48' : '1px solid #c4b5fd',
                backgroundColor: paymentMethod === 'vodafone_cash' ? '#ffffff' : '#f5f3ff',
                color: paymentMethod === 'vodafone_cash' ? '#be123c' : '#6b21a8',
                fontSize: '11.5px',
                fontWeight: 800,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              {t('delivery_reps.van_sale_checkout_modal.s31_short', "فودافون كاش")}
            </button>
          </div>

          <input
            type="text"
            aria-label={t('delivery_reps.van_sale_checkout_modal.s32', "رقم العملية / المرجع البنكي (اختياري)")}
            inputMode="numeric" value={transferReference}
            onChange={(e) => {
              setTransferReference(e.target.value);
              setValidationError('');
            }}
            placeholder={t('delivery_reps.van_sale_checkout_modal.s33_short', "رقم مرجع التحويل (اختياري)")}
            style={{
              width: '100%',
              height: '32px',
              padding: '0 8px',
              borderRadius: '6px',
              border: '1px solid #c4b5fd',
              fontSize: '12px',
              backgroundColor: '#ffffff',
              boxSizing: 'border-box',
              direction: 'ltr',
              textAlign: 'right',
            }}
          />

          <div
            style={{
              fontSize: '10.5px',
              color: '#5b21b6',
              backgroundColor: '#ede9fe',
              padding: '3px 7px',
              borderRadius: '5px',
              fontWeight: 700,
              textAlign: 'center',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {t('delivery_reps.van_sale_checkout_modal.s34_short', "فصل مالي: محول للشركة ولا يُحتسب كاش على المندوب")}
          </div>
        </div>
      )}
    </>
  );
}

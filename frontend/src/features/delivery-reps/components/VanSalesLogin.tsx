import { useTranslation } from 'react-i18next';
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { TruckIcon } from '@/shared/components/icons/AppIcons';
import { driverPortalApi } from '@/shared/api/delivery-reps.api';
import { toast } from '@/shared/components/system-alert';
import { applyVanClockResponse, clockSkewWarningAr, isClockSkewWarning } from '../utils/van-clock';
import { purgeLegacyDriverLocalStorage } from '@/shared/api/driver-session-storage';
import { isVanRepShell } from '@/lib/van-rep-shell';
import { VanAboutBrandLine } from './VanAboutBrandLine';
import { VanApkDownloadBanner } from './VanApkDownloadBanner';

interface VanSalesLoginProps {
  onLoginSuccess: (session: any) => void;
}

export const VanSalesLogin: React.FC<VanSalesLoginProps> = ({ onLoginSuccess }) => {
  const { t: __t } = useTranslation();
  // No stored PIN / offline auth cache exists anymore: the login form
  // only prefills the last phone number, and any legacy localStorage
  // session copy (which carried the plaintext PIN) is purged on sight.
  const [phoneInput, setPhoneInput] = useState(() => {
    purgeLegacyDriverLocalStorage();
    return (typeof localStorage !== 'undefined' ? localStorage.getItem('zs_van_driver_last_phone') : '') || '';
  });
  const [pinInput, setPinInput] = useState('');
  const [loginError, setLoginError] = useState('');
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [disambiguationTenants, setDisambiguationTenants] = useState<Array<{ id: string; name: string; slug: string }> | null>(null);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError('');
    setDisambiguationTenants(null);
    const cleanPhone = phoneInput.trim();
    const cleanPin = pinInput.trim();
    if (!cleanPhone || !cleanPin) {
      setLoginError('يرجى إدخال رقم الهاتف ورمز الـ PIN');
      return;
    }

    setIsLoggingIn(true);
    try {
      const urlParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
      const companyCode = urlParams?.get('c') || urlParams?.get('tenant') || (typeof localStorage !== 'undefined' ? localStorage.getItem('zs_driver_last_company_code') : null) || undefined;
      const res = await driverPortalApi.login(cleanPhone, cleanPin, companyCode);
      if (companyCode) {
        localStorage.setItem('zs_driver_last_company_code', companyCode);
      }
      localStorage.setItem('zs_van_driver_last_phone', cleanPhone);
      const clockSkew = applyVanClockResponse(res);
      if (isClockSkewWarning(clockSkew)) toast.warning(clockSkewWarningAr(clockSkew!), undefined, 10000);
      onLoginSuccess(res);
    } catch (err: any) {
      const details = err?.details || err?.error?.details || err?.response?.data?.details || err?.response?.data || err;
      const tenants = details?.tenants || details?.error?.tenants || err?.tenants;
      const code = err?.code || details?.code || details?.error?.code || err?.response?.data?.code;

      if ((code === 'MULTIPLE_TENANTS' || code === 'AMBIGUOUS_DRIVER_TENANT') && Array.isArray(tenants) && tenants.length > 0) {
        setDisambiguationTenants(tenants);
        return;
      }
      setLoginError(err.message || 'بيانات الدخول غير صحيحة، تأكد من رقم الهاتف والرمز السري');
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleSelectTenant = async (tenantId: string) => {
    setIsLoggingIn(true);
    setLoginError('');
    try {
      const cleanPhone = phoneInput.trim();
      const cleanPin = pinInput.trim();
      const res = await driverPortalApi.login(cleanPhone, cleanPin, tenantId);
      localStorage.setItem('zs_driver_last_company_code', tenantId);
      localStorage.setItem('zs_van_driver_last_phone', cleanPhone);
      setDisambiguationTenants(null);
      const clockSkew = applyVanClockResponse(res);
      if (isClockSkewWarning(clockSkew)) toast.warning(clockSkewWarningAr(clockSkew!), undefined, 10000);
      onLoginSuccess(res);
    } catch (err: any) {
      setLoginError(err.message || 'تعذر تسجيل الدخول للمنشأة المحددة');
    } finally {
      setIsLoggingIn(false);
    }
  };

  return (
    <div
      dir="rtl"
      style={{
        minHeight: '100vh',
        backgroundColor: '#f8fafc',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
        boxSizing: 'border-box',
        fontFamily: 'inherit',
      }}
    >
      <div
        style={{
          maxWidth: '440px',
          width: '100%',
          backgroundColor: '#ffffff',
          borderRadius: '16px',
          border: '1px solid #e2e8f0',
          padding: '32px 24px',
          boxShadow: '0 8px 30px rgba(15, 23, 42, 0.06)',
          boxSizing: 'border-box',
        }}
      >
        <div style={{ textAlign: 'center', marginBottom: '24px' }}>
          <div
            style={{
              width: '64px',
              height: '64px',
              borderRadius: '16px',
              background: '#eff6ff',
              border: '1px solid #bfdbfe',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: '12px',
              boxShadow: '0 4px 12px rgba(37, 99, 235, 0.12)',
            }}
          >
            <TruckIcon size={32} color="#170e5e" strokeWidth={1.8} />
          </div>
          <div>
            <span
              style={{
                display: 'inline-block',
                background: '#f0f9ff',
                color: '#0284c7',
                border: '1px solid #bae6fd',
                borderRadius: '20px',
                padding: '2px 10px',
                fontSize: '11px',
                fontWeight: 800,
                marginBottom: '8px',
              }}
            >
              {__t('delivery_reps.van_sales_login.s0', __t('delivery_reps.van_sales_login.s0', "فان كاشير • بيع وتوزيع ميداني"))}
            </span>
          </div>
          <h1 style={{ margin: 0, fontSize: '20px', fontWeight: 900, color: '#0f172a' }}>
            {__t('delivery_reps.van_sales_login.s1', __t('delivery_reps.van_sales_login.s1', "بوابة مبيعات سيارات التوزيع والفان"))}
          </h1>
          <p style={{ margin: '6px 0 0', fontSize: '12.5px', color: '#64748b', lineHeight: 1.5 }}>
            {__t('delivery_reps.van_sales_login.s2', __t('delivery_reps.van_sales_login.s2', "أدخل رقم الهاتف والرمز السري (PIN) لمباشرة خط السير وفواتير السيارة"))}
          </p>
        </div>

        {loginError && (
          <div
            style={{
              background: '#fef2f2',
              border: '1px solid #fecaca',
              borderRadius: '8px',
              padding: '10px 12px',
              marginBottom: '16px',
              fontSize: '12.5px',
              color: '#dc2626',
              fontWeight: 600,
              textAlign: 'center',
            }}
          >
            {loginError}
          </div>
        )}

        <form onSubmit={handleLoginSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
              {__t('delivery_reps.van_sales_login.s5', __t('delivery_reps.van_sales_login.s5', "رقم هاتف المندوب"))}
            </label>
            <input
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              placeholder={__t('delivery_reps.van_sales_login.s6', __t('delivery_reps.van_sales_login.s6', "مثال: 01012345678"))}
              value={phoneInput}
              onChange={(e) => setPhoneInput(e.target.value)}
              required
              style={{
                width: '100%',
                height: '46px',
                padding: '0 14px',
                borderRadius: '10px',
                border: '1.5px solid #cbd5e1',
                fontSize: '15px',
                boxSizing: 'border-box',
                background: '#ffffff',
                direction: 'ltr',
                textAlign: 'right',
                outline: 'none',
              }}
            />
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
              {__t('delivery_reps.van_sales_login.s7', __t('delivery_reps.van_sales_login.s7', "كلمة المرور أو الرمز السري (Password / PIN)"))}
            </label>
            <input
              type="password"
              maxLength={64}
              placeholder="••••••••"


              value={pinInput}
              onChange={(e) => setPinInput(e.target.value)}
              required
              style={{
                width: '100%',
                height: '46px',
                padding: '0 14px',
                borderRadius: '10px',
                border: '1.5px solid #cbd5e1',
                fontSize: '18px',
                boxSizing: 'border-box',
                background: '#ffffff',
                direction: 'ltr',
                textAlign: 'left',

                outline: 'none',
              }} autoComplete="new-password" data-lpignore="true" data-1p-ignore="true" data-form-type="other" autoCorrect="off" autoCapitalize="off" spellCheck={false} />
            <span style={{ display: 'block', fontSize: '11px', color: '#94a3b8', marginTop: '4px' }}>
              {__t('delivery_reps.van_sales_login.s8', __t('delivery_reps.van_sales_login.s8', "* الرمز السري المخصص لمندوب الفان من إدارة المستودعات"))}
            </span>
          </div>

          <button
            type="submit"
            disabled={isLoggingIn}
            style={{
              width: '100%',
              height: '48px',
              padding: '0 16px',
              background: '#170e5e',
              color: '#ffffff',
              border: 'none',
              borderRadius: '10px',
              fontSize: '14.5px',
              fontWeight: 800,
              cursor: 'pointer',
              boxShadow: '0 4px 14px rgba(23, 14, 94, 0.25)',
              marginTop: '4px',
              opacity: isLoggingIn ? 0.7 : 1,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {isLoggingIn ? __t('delivery_reps.van_sales_login.s9', __t('delivery_reps.van_sales_login.s9', "جاري التحقق...")) : __t('delivery_reps.van_sales_login.s10', __t('delivery_reps.van_sales_login.s10', "تسجيل الدخول ومباشرة البيع"))}
          </button>
        </form>

        {!isVanRepShell() && (
        <div style={{ marginTop: '20px', paddingTop: '16px', borderTop: '1px solid #f1f5f9', display: 'flex', flexDirection: 'column', gap: '10px', textAlign: 'center' }}>
          <Link
            to="/driver"
            style={{
              fontSize: '12px',
              fontWeight: 700,
              color: '#0284c7',
              textDecoration: 'none',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
            }}
          >
            <span>{__t('delivery_reps.van_sales_login.s11', __t('delivery_reps.van_sales_login.s11', "الانتقال لبوابة طياري التوصيل والدليفري ←"))}</span>
          </Link>
          <Link
            to="/hub"
            style={{
              fontSize: '12px',
              fontWeight: 600,
              color: '#64748b',
              textDecoration: 'none',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
            }}
          >
            <span>{__t('delivery_reps.van_sales_login.s12', __t('delivery_reps.van_sales_login.s12', "← العودة لمركز البوابات"))}</span>
          </Link>
        </div>
        )}
      </div>

      <div style={{ maxWidth: '440px', width: '100%' }}>
        <VanApkDownloadBanner />
      </div>

      <VanAboutBrandLine />

      {disambiguationTenants && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.65)',
            backdropFilter: 'blur(4px)',
            zIndex: 9999,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px',
          }}
        >
          <div
            style={{
              backgroundColor: '#ffffff',
              borderRadius: '16px',
              border: '1px solid #e2e8f0',
              maxWidth: '460px',
              width: '100%',
              overflow: 'hidden',
              boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.2)',
            }}
          >
            <div style={{ padding: '20px 24px', borderBottom: '1px solid #f1f5f9' }}>
              <h3 style={{ fontSize: '16px', fontWeight: 800, color: '#0f172a', margin: '0 0 6px' }}>
                {__t('delivery_reps.van_sales_login.s13', __t('delivery_reps.van_sales_login.s13', "تعدد حسابات المنشآت"))}
              </h3>
              <p style={{ fontSize: '13px', color: '#64748b', margin: 0 }}>
                {__t('delivery_reps.van_sales_login.s14', __t('delivery_reps.van_sales_login.s14', "رقم الهاتف مسجل لدى أكثر من شركة. اختر المنشأة المراد إدارة سيارات التوزيع فيها:"))}
              </p>
            </div>

            <div style={{ padding: '16px 24px', display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '280px', overflowY: 'auto' }}>
              {disambiguationTenants.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  disabled={isLoggingIn}
                  onClick={() => handleSelectTenant(t.id)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '12px 14px',
                    borderRadius: '12px',
                    border: '1px solid #e2e8f0',
                    backgroundColor: '#ffffff',
                    cursor: isLoggingIn ? 'not-allowed' : 'pointer',
                    transition: 'all 0.15s ease-in-out',
                    textAlign: 'right',
                    width: '100%',
                  }}
                >
                  <div>
                    <div style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>{t.name}</div>
                    <div style={{ fontSize: '12px', color: '#64748b' }}>{__t('delivery_reps.van_sales_login.s15', __t('delivery_reps.van_sales_login.s15', "كود المنشأة:"))} {t.slug || t.id}</div>
                  </div>
                </button>
              ))}
            </div>

            <div style={{ padding: '12px 24px 20px', borderTop: '1px solid #f1f5f9', display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                disabled={isLoggingIn}
                onClick={() => setDisambiguationTenants(null)}
                style={{
                  padding: '8px 16px',
                  borderRadius: '8px',
                  border: '1px solid #cbd5e1',
                  backgroundColor: '#ffffff',
                  color: '#475569',
                  fontSize: '13px',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {__t('delivery_reps.van_sales_login.s16', __t('delivery_reps.van_sales_login.s16', "إلغاء"))}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

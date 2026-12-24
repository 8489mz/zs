import React, { useState } from 'react';
import { TruckIcon } from '@/shared/components/icons/AppIcons';

/*
 * INV-VAN-ABOUT-BRAND-LINE (2026-12-24, owner): the small «منظومة زد
 * لإدارة التوزيع والجملة» line at the bottom of the rep daily
 * (اليومية/settlement) tab and on the van rep login screen. Tapping
 * it opens a brief about sheet. There is NO program contact constant
 * in the codebase yet (no support phone/website — VANS_CAPABILITIES
 * 2026-12-24: «no website yet»), so the sheet invents none: support
 * wording stays generic until the owner supplies real contact data.
 * The header build hash is untouched — the owner uses it to verify
 * the rep pulled the latest update.
 */
export const VAN_BRAND_LINE = 'منظومة زد لإدارة التوزيع والجملة';

const VAN_ABOUT_FEATURES: Array<{ title: string; detail: string }> = [
  { title: 'بيع ميداني من السيارة', detail: 'فواتير كاش وآجل وبطاقة ومحفظة من عهدة السيارة مباشرة' },
  { title: 'خط سير وزيارات', detail: 'ترتيب عملاء اليوم وتسجيل الزيارات بموقع GPS' },
  { title: 'تحصيلات ومرتجعات', detail: 'سندات قبض من مديونية العملاء ومرتجعات ميدانية موثقة' },
  { title: 'أرصدة وحدود ائتمان', detail: 'مديونية كل عميل وحدّه الائتماني ظاهرين قبل البيع' },
  { title: 'تصفية يومية', detail: 'مطابقة كاش الدرج والتحصيلات والمصروفات وإغلاق اليومية' },
  { title: 'شغل بدون إنترنت', detail: 'البيع والتحصيل والطباعة يشتغلوا أوفلاين ويتزامنوا عند عودة الشبكة' },
  { title: 'طباعة بلوتوث', detail: 'إيصال حراري 80مم من طابعة الحزام مباشرة من الموبايل' },
];

export const VanAboutBrandLine: React.FC = () => {
  const [isOpen, setIsOpen] = useState(false);

  return (
    <>
      <div style={{ textAlign: 'center', padding: '10px 0 2px' }}>
        <button
          type="button"
          data-testid="van-about-brand-line"
          aria-haspopup="dialog"
          onClick={() => setIsOpen(true)}
          style={{
            background: 'none',
            border: 'none',
            padding: '4px 8px',
            fontSize: '10.5px',
            fontWeight: 600,
            color: '#94a3b8',
            cursor: 'pointer',
            fontFamily: 'inherit',
          }}
        >
          {VAN_BRAND_LINE}
        </button>
      </div>

      {isOpen && (
        <div
          role="presentation"
          onClick={() => setIsOpen(false)}
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.55)',
            zIndex: 9999,
            display: 'flex',
            alignItems: 'flex-end',
            justifyContent: 'center',
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={VAN_BRAND_LINE}
            data-testid="van-about-sheet"
            dir="rtl"
            onClick={(e) => e.stopPropagation()}
            style={{
              backgroundColor: '#ffffff',
              borderRadius: '16px 16px 0 0',
              width: '100%',
              maxWidth: '480px',
              maxHeight: '85vh',
              overflowY: 'auto',
              padding: '18px 18px calc(18px + env(safe-area-inset-bottom, 0px))',
              boxSizing: 'border-box',
              boxShadow: '0 -8px 30px rgba(15, 23, 42, 0.18)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '6px' }}>
              <div
                style={{
                  width: '40px',
                  height: '40px',
                  borderRadius: '10px',
                  background: '#eff6ff',
                  border: '1px solid #bfdbfe',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <TruckIcon size={22} color="#170e5e" strokeWidth={1.8} />
              </div>
              <div>
                <h2 style={{ margin: 0, fontSize: '15px', fontWeight: 900, color: '#0f172a' }}>{VAN_BRAND_LINE}</h2>
                <p style={{ margin: '2px 0 0', fontSize: '11.5px', color: '#64748b' }}>
                  منظومة مندوب التوزيع والجملة — من تحميل السيارة لتصفية اليومية
                </p>
              </div>
            </div>

            <ul style={{ listStyle: 'none', margin: '10px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {VAN_ABOUT_FEATURES.map((feature) => (
                <li
                  key={feature.title}
                  style={{
                    backgroundColor: '#f8fafc',
                    border: '1px solid #f1f5f9',
                    borderRadius: '10px',
                    padding: '8px 12px',
                  }}
                >
                  <span style={{ display: 'block', fontSize: '12.5px', fontWeight: 800, color: '#170e5e' }}>{feature.title}</span>
                  <span style={{ display: 'block', fontSize: '11.5px', color: '#475569', marginTop: '1px', lineHeight: 1.5 }}>{feature.detail}</span>
                </li>
              ))}
            </ul>

            <p style={{ margin: '12px 0 0', fontSize: '11.5px', color: '#64748b', textAlign: 'center', lineHeight: 1.6 }}>
              للدعم أو الاستفسار عن حسابك، تواصل مع إدارة منشأتك.
            </p>

            <button
              type="button"
              onClick={() => setIsOpen(false)}
              style={{
                width: '100%',
                height: '44px',
                marginTop: '12px',
                background: '#170e5e',
                color: '#ffffff',
                border: 'none',
                borderRadius: '10px',
                fontSize: '13.5px',
                fontWeight: 800,
                cursor: 'pointer',
                fontFamily: 'inherit',
              }}
            >
              إغلاق
            </button>
          </div>
        </div>
      )}
    </>
  );
};

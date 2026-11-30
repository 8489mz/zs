import { useTranslation } from 'react-i18next';
import { DialogShell } from '@/shared/components/dialog-shell';
import { Button } from '@/shared/ui/button';
import { KeyboardIcon, XIcon } from '@/shared/components/icons/AppIcons';

interface ShortcutEntry {
  keys: string;
  label: string;
  rtlKeys?: boolean;
}

interface ShortcutSection {
  title: string;
  items: ShortcutEntry[];
}

export interface PosShortcutsHelpModalProps {
  open: boolean;
  onClose: () => void;
  isRestaurantActive?: boolean;
}

export function PosShortcutsHelpModal({
  open,
  onClose,
  isRestaurantActive = false,
}: PosShortcutsHelpModalProps) {
  const { t } = useTranslation();

  if (!open) return null;

  const sections: ShortcutSection[] = [
    {
      title: t('pos.shortcuts_group_scan', 'البحث، الفحص، والكميات'),
      items: [
        { keys: 'F6', label: t('pos.shortcut_f6', 'التركيز الفوري في خانة الباركود والبحث') },
        { keys: 'F5', label: t('pos.shortcut_f5', 'فحص السعر والرصيد السريع دون إضافة للسلة') },
        { keys: '5 * باركود', label: t('pos.shortcut_qty_prefix', 'إضافة كمية محددة مباشرة بمسحة واحدة'), rtlKeys: true },
        { keys: '* كمية', label: t('pos.shortcut_qty_suffix', 'تعديل كمية آخر صنف مضاف (مثال: *3)'), rtlKeys: true },
        { keys: '+ / -', label: t('pos.shortcut_plus_minus', 'زيادة أو إنقاص الصنف المحدد عند فراغ البحث') },
        { keys: 'Delete', label: t('pos.shortcut_delete', 'حذف الصنف المحدد من السلة (مع تأكيد)') },
        { keys: 'Esc', label: t('pos.shortcut_esc', 'مسح البحث أو تفريغ السلة / إغلاق النافذة') },
        { keys: 'F10 / F11', label: t('pos.shortcut_f10_f11', 'إخفاء القائمة الجانبية / وضع ملء الشاشة') },
      ],
    },
    {
      title: t('pos.shortcuts_group_checkout', 'الدفع، الفواتير المعلقة، والطباعة'),
      items: [
        { keys: 'F2', label: t('pos.shortcut_f2', 'فتح نافذة إتمام البيع / تأكيد الفاتورة') },
        { keys: 'Enter', label: t('pos.shortcut_enter', 'تأكيد الدفع من مبلغ الدفع، ثم فاتورة جديدة') },
        { keys: 'Alt + 1..4', label: t('pos.shortcut_alt_pay', 'تبديل وسيلة الدفع داخل نافذة إتمام البيع') },
        { keys: 'F4', label: t('pos.shortcut_f4', 'تعليق الفاتورة الحالية مؤقتاً') },
        {
          keys: 'F3',
          label: isRestaurantActive
            ? t('pos.shortcut_f3_rest', 'فتح خريطة الطاولات والفواتير المفتوحة')
            : t('pos.shortcut_f3', 'عرض واسترجاع الفواتير المعلقة'),
        },
        { keys: 'Alt + 1..3', label: t('pos.shortcut_alt_recall', 'استرجاع سريع لأول 3 فواتير معلقة') },
        { keys: 'F7', label: t('pos.shortcut_f7', 'مكتب الطلبات الهاتفية والتوصيل') },
        { keys: 'F9 / F12', label: t('pos.shortcut_f9_f12', 'إعادة طباعة الفواتير (F9) / طباعة A4 (F12)') },
      ],
    },
  ];

  return (
    <DialogShell
      open={open}
      onClose={onClose}
      width="min(840px, calc(100vw - 24px))"
      maxHeight="92vh"
      ariaLabel={t('pos.shortcuts_help_title', 'دليل اختصارات لوحة المفاتيح')}
      zIndex={1180}
    >
      <div
        dir="rtl"
        style={{
          display: 'flex',
          flexDirection: 'column',
          background: '#ffffff',
          borderRadius: '14px',
          overflow: 'hidden',
          boxSizing: 'border-box',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            padding: '10px 16px',
            borderBottom: '1px solid #e2e8f0',
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div
              style={{
                width: '32px',
                height: '32px',
                borderRadius: '8px',
                background: '#eef2ff',
                border: '1px solid #c7d2fe',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <KeyboardIcon size={17} color="#170e5e" />
            </div>
            <div>
              <div style={{ fontSize: '15.5px', fontWeight: 800, color: '#0f172a', lineHeight: 1.25 }}>
                {t('pos.shortcuts_help_title', 'دليل اختصارات الكاشير السريعة (F1)')}
              </div>
              <p style={{ margin: '2px 0 0', fontSize: '12px', color: '#64748b' }}>
                {t('pos.shortcuts_help_subtitle', 'اختصارات لوحة المفاتيح لتسريع البيع اليومي دون الحاجة للماوس')}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="standard-dialog-close-btn"
            aria-label={t('common.close', 'إغلاق')}
            onClick={onClose}
            style={{
              width: '28px',
              height: '28px',
              borderRadius: '50%',
              background: '#f1f5f9',
              border: '1px solid #e2e8f0',
              color: '#475569',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              padding: 0,
              flexShrink: 0,
            }}
          >
            <XIcon size={15} />
          </button>
        </div>

        {/* Body */}
        <div
          style={{
            padding: '12px 16px',
            display: 'grid',
            gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
            gap: '12px',
            boxSizing: 'border-box',
          }}
        >
          {sections.map((section) => (
            <div
              key={section.title}
              style={{
                border: '1px solid #e2e8f0',
                borderRadius: '11px',
                background: '#f8fafc',
                padding: '10px 13px',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
              }}
            >
              <div style={{ fontSize: '13px', fontWeight: 700, color: '#170e5e', paddingBottom: '6px', borderBottom: '1px solid #e2e8f0' }}>
                {section.title}
              </div>
              {section.items.map((item) => (
                <div
                  key={item.keys + item.label}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    padding: '2px 0',
                  }}
                >
                  <span style={{ fontSize: '12.5px', fontWeight: 500, color: '#334155', lineHeight: 1.35 }}>
                    {item.label}
                  </span>
                  <kbd
                    dir={item.rtlKeys ? 'rtl' : 'ltr'}
                    style={{
                      fontSize: '13px',
                      fontWeight: 500,
                      color: '#0f172a',
                      background: '#ffffff',
                      border: '1px solid #cbd5e1',
                      borderBottomWidth: '2px',
                      borderRadius: '6px',
                      padding: '3px 10px',
                      letterSpacing: '0.02em',
                      lineHeight: 1.25,
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                      fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
                    }}
                  >
                    {item.keys}
                  </kbd>
                </div>
              ))}
            </div>
          ))}
        </div>

        {/* Footer */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            padding: '9px 16px',
            borderTop: '1px solid #e2e8f0',
            background: '#f8fafc',
            flexShrink: 0,
          }}
        >
          <Button type="button" variant="primary" onClick={onClose} style={{ height: '34px', padding: '0 18px', fontSize: '12.5px', fontWeight: 700 }}>
            {t('common.close_esc', 'إغلاق (Esc)')}
          </Button>
        </div>
      </div>
    </DialogShell>
  );
}

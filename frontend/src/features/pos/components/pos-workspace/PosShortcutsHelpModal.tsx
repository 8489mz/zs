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
  badge?: string;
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
      title: t('pos.shortcuts_group_system', 'اختصارات المنظومة العامة'),
      badge: t('pos.shortcuts_anywhere_badge', 'من أي شاشة'),
      items: [
        { keys: 'Ctrl + /', label: t('pos.shortcut_global_search', 'البحث الشامل (شاشات، أصناف، فواتير، عملاء)') },
        { keys: 'Ctrl + Alt + D', label: t('pos.shortcut_supplier_pay', 'الدفع السريع للموردين') },
        { keys: 'Ctrl + Alt + C', label: t('pos.shortcut_customer_collect', 'التحصيل السريع من العملاء') },
        { keys: 'Ctrl + Alt + X', label: t('pos.shortcut_cash_advance', 'صرف سُلفة نقدية أو دفعة لموظف') },
        { keys: 'Ctrl + Alt + S', label: t('pos.shortcut_quick_offers', 'إدارة العروض والخصومات السريعة') },
        { keys: 'Ctrl + Alt + H', label: t('pos.shortcut_quick_attendance', 'تسجيل الحضور والانصراف السريع للموظفين') },
        { keys: 'Ctrl + Alt + P', label: t('pos.shortcut_global_price_check', 'فحص السعر والرصيد السريع من أي شاشة') },
        { keys: 'Ctrl + Alt + E', label: t('pos.shortcut_quick_expense', 'تسجيل مصروف تشغيلي جديد سريعاً') },
        { keys: 'Ctrl + Alt + K', label: t('pos.shortcut_open_pos', 'فتح شاشة الكاشير (نقطة البيع) فوراً') },
        { keys: 'Ctrl + Alt + B', label: t('pos.shortcut_new_purchase', 'إنشاء فاتورة شراء جديدة') },
        { keys: 'Ctrl + Alt + A', label: t('pos.shortcut_ai_copilot', 'فتح المستشار الذكي (زاد AI)') },
        { keys: 'Alt + Backspace', label: t('pos.shortcut_nav_back', 'الرجوع للشاشة السابقة في النظام') },
      ],
    },
    {
      title: t('pos.shortcuts_group_scan', 'الكاشير: البحث، الفحص، والكميات'),
      items: [
        { keys: 'F6', label: t('pos.shortcut_f6', 'التركيز الفوري في خانة الباركود والبحث') },
        { keys: 'F5', label: t('pos.shortcut_f5', 'فحص السعر والرصيد السريع دون إضافة للسلة') },
        { keys: '5 * باركود', label: t('pos.shortcut_qty_prefix', 'إضافة كمية محددة مباشرة بمسحة واحدة'), rtlKeys: true },
        { keys: '* كمية', label: t('pos.shortcut_qty_suffix', 'تعديل كمية آخر صنف مضاف (مثال: *3)'), rtlKeys: true },
        { keys: '+ / -', label: t('pos.shortcut_plus_minus', 'زيادة أو إنقاص الصنف المحدد عند فراغ البحث') },
        { keys: '↑ / ↓', label: t('pos.shortcut_arrows', 'التنقل بين أصناف السلة بالأسهم') },
        { keys: 'Delete', label: t('pos.shortcut_delete', 'حذف الصنف المحدد من السلة (مع تأكيد)') },
        { keys: 'F8', label: t('pos.shortcut_f8', 'إضافة خدمة سريعة / بند مباشر للسلة') },
        { keys: 'Ctrl + Alt + N', label: t('pos.shortcut_new_product', 'إضافة صنف جديد (مودال بالكاشير أو صفحة الصنف)') },
        { keys: 'Ctrl + Enter', label: t('pos.shortcut_ctrl_enter', 'حفظ الصنف سريعاً داخل نماذج الأصناف') },
        { keys: 'Esc', label: t('pos.shortcut_esc', 'مسح البحث أو تفريغ السلة / إغلاق النافذة') },
      ],
    },
    {
      title: t('pos.shortcuts_group_checkout', 'الكاشير: الدفع، المعلقة، والطباعة'),
      items: [
        { keys: 'F2', label: t('pos.shortcut_f2', 'فتح نافذة إتمام البيع / تأكيد الفاتورة') },
        { keys: 'Enter', label: t('pos.shortcut_enter', 'تأكيد الدفع من مبلغ الدفع، ثم فاتورة جديدة') },
        { keys: 'Alt + 1..4', label: t('pos.shortcut_alt_pay', 'تبديل وسيلة الدفع داخل نافذة إتمام البيع') },
        { keys: 'F4', label: t('pos.shortcut_f4', 'تعليق الفاتورة الحالية (Shift + F4 للعرض)') },
        {
          keys: 'F3',
          label: isRestaurantActive
            ? t('pos.shortcut_f3_rest', 'فتح خريطة الطاولات والفواتير المفتوحة')
            : t('pos.shortcut_f3', 'عرض واسترجاع الفواتير المعلقة'),
        },
        { keys: 'Alt + 1..3', label: t('pos.shortcut_alt_recall', 'استرجاع سريع لأول 3 فواتير معلقة') },
        { keys: 'Ctrl + Alt + F', label: t('pos.shortcut_draft_switcher', 'مبدّل الفواتير المعلقة السريع (استمرار وإفلات)') },
        { keys: 'F7', label: t('pos.shortcut_f7', 'مكتب الطلبات الهاتفية والتوصيل') },
        { keys: 'F9 / F12', label: t('pos.shortcut_f9_f12', 'إعادة طباعة الفواتير (F9) / طباعة A4 (F12)') },
        { keys: 'F10 / F11', label: t('pos.shortcut_f10_f11', 'إخفاء القائمة الجانبية (F10) / ملء الشاشة (F11)') },
        { keys: 'F1', label: t('pos.shortcut_f1', 'فتح أو إغلاق دليل الاختصارات من أي شاشة') },
      ],
    },
  ];

  return (
    <DialogShell
      open={open}
      onClose={onClose}
      width="min(1160px, calc(100vw - 24px))"
      maxHeight="92vh"
      ariaLabel={t('pos.shortcuts_help_title', 'دليل اختصارات المنظومة والكاشير السريعة')}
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
              <div style={{ fontSize: '15px', fontWeight: 800, color: '#0f172a', lineHeight: 1.25 }}>
                {t('pos.shortcuts_help_title', 'دليل اختصارات المنظومة والكاشير السريعة (F1)')}
              </div>
              <p style={{ margin: '2px 0 0', fontSize: '11.5px', color: '#64748b' }}>
                {t('pos.shortcuts_help_subtitle', 'تعمل جميع اختصارات Ctrl + Alt باللغتين العربية والإنجليزية لتسريع العمل اليومي دون الحاجة للماوس')}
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

        {/* Body — 3 balanced columns for 14"-32" zero outer scroll */}
        <div
          style={{
            padding: '11px 14px',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
            gap: '10px',
            boxSizing: 'border-box',
          }}
        >
          {sections.map((section) => (
            <div
              key={section.title}
              style={{
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                background: '#f8fafc',
                padding: '9px 11px',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                minWidth: 0,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '6px',
                  fontSize: '12.5px',
                  fontWeight: 700,
                  color: '#170e5e',
                  paddingBottom: '5px',
                  borderBottom: '1px solid #e2e8f0',
                }}
              >
                <span>{section.title}</span>
                {section.badge ? (
                  <span
                    style={{
                      fontSize: '10.5px',
                      fontWeight: 600,
                      color: '#1e40af',
                      background: '#eef2ff',
                      border: '1px solid #c7d2fe',
                      borderRadius: '999px',
                      padding: '1px 7px',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {section.badge}
                  </span>
                ) : null}
              </div>
              {section.items.map((item) => (
                <div
                  key={item.keys + item.label}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    padding: '1.5px 0',
                  }}
                >
                  <span style={{ fontSize: '11.8px', fontWeight: 500, color: '#334155', lineHeight: 1.3 }}>
                    {item.label}
                  </span>
                  <kbd
                    dir={item.rtlKeys ? 'rtl' : 'ltr'}
                    style={{
                      fontSize: '11.5px',
                      fontWeight: 600,
                      color: '#0f172a',
                      background: '#ffffff',
                      border: '1px solid #cbd5e1',
                      borderBottomWidth: '2px',
                      borderRadius: '5px',
                      padding: '2px 7px',
                      letterSpacing: '0.01em',
                      lineHeight: 1.2,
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
            justifyContent: 'space-between',
            gap: '10px',
            padding: '8px 16px',
            borderTop: '1px solid #e2e8f0',
            background: '#f8fafc',
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: '11.5px', color: '#64748b' }}>
            {t('pos.shortcuts_help_footer_hint', 'تعمل اختصارات كل شاشة حسب صلاحيات المستخدم الحالية')}
          </span>
          <Button type="button" variant="primary" onClick={onClose} style={{ height: '32px', padding: '0 16px', fontSize: '12px', fontWeight: 700 }}>
            {t('common.close_esc', 'إغلاق (Esc / F1)')}
          </Button>
        </div>
      </div>
    </DialogShell>
  );
}

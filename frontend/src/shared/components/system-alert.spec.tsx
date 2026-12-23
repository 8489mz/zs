/*
 * Owner finding 2026-12-23 (live iPhone): retrying a GPS-blocked
 * visit stacked the identical warning toast x3 (x5 earlier) and the
 * success toast x2. Identical toasts (same variant, title, message)
 * must refresh the one already on screen instead of stacking;
 * different messages still stack.
 */
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  SystemAlertProvider,
  applyToastDedupe,
  toast,
  type ToastItem,
} from './system-alert';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

const GPS_WARNING = 'يلزم تفعيل الـ GPS لبدء الزيارة الميدانية وتوثيق التواجد';

function item(id: string, message: string, variant: ToastItem['variant'] = 'warning'): ToastItem {
  return { id, message, variant, duration: 3500 };
}

describe('applyToastDedupe', () => {
  it('identical message+variant replaces instead of stacking', () => {
    const once = applyToastDedupe([], item('a', GPS_WARNING));
    const twice = applyToastDedupe(once, item('a', GPS_WARNING));
    const thrice = applyToastDedupe(twice, item('a', GPS_WARNING));
    expect(thrice).toHaveLength(1);
    expect(thrice[0].message).toBe(GPS_WARNING);
  });

  it('different messages and different variants still stack', () => {
    let list = applyToastDedupe([], item('a', GPS_WARNING));
    list = applyToastDedupe(list, item('b', 'تم بدء الزيارة', 'success'));
    list = applyToastDedupe(list, item('c', GPS_WARNING, 'error'));
    expect(list).toHaveLength(3);
  });
});

describe('SystemAlertProvider toast dedupe', () => {
  it('retrying the GPS warning shows one toast, not a stack', () => {
    render(
      <SystemAlertProvider>
        <div>van</div>
      </SystemAlertProvider>,
    );
    act(() => {
      toast.warning(GPS_WARNING);
      toast.warning(GPS_WARNING);
      toast.warning(GPS_WARNING);
    });
    expect(screen.getAllByText(GPS_WARNING)).toHaveLength(1);

    act(() => {
      toast.success('تم التقاط إحداثيات GPS وبدأت الزيارة');
      toast.success('تم التقاط إحداثيات GPS وبدأت الزيارة');
    });
    expect(screen.getAllByText('تم التقاط إحداثيات GPS وبدأت الزيارة')).toHaveLength(1);
    expect(screen.getAllByText(GPS_WARNING)).toHaveLength(1);
  });
});

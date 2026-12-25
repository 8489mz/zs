/*
 * Owner finding 2026-12-23 (live iPhone): the home-screen shortcut
 * denied geolocation while Safari allowed it, and the GPS-required
 * dialog showed Android steps (notification shade / Location icon)
 * that do not exist on iOS. The dialog must pick its fix steps from
 * the real platform: iOS gets the Safari aA / Website Settings /
 * Location Services / re-add-shortcut steps, Android keeps its own.
 */
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VanGpsMandatoryModal } from './VanGpsMandatoryModal';
import {
  detectVanGpsPlatform,
  vanGpsStepKeys,
} from '../utils/van-gps-platform.util';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const IPADOS_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

function setUserAgent(ua: string, maxTouchPoints = 0) {
  Object.defineProperty(window.navigator, 'userAgent', {
    value: ua,
    configurable: true,
  });
  Object.defineProperty(window.navigator, 'maxTouchPoints', {
    value: maxTouchPoints,
    configurable: true,
  });
}

afterEach(() => {
  setUserAgent('Mozilla/5.0', 0);
});

describe('detectVanGpsPlatform', () => {
  it('iPhone Safari and the home-screen web app are iOS', () => {
    expect(detectVanGpsPlatform({ userAgent: IPHONE_UA }).platform).toBe('ios');
    expect(
      detectVanGpsPlatform({ userAgent: IPHONE_UA, standalone: true }),
    ).toEqual({ platform: 'ios', standalone: true });
  });

  it('iPadOS desktop UA with touch points is iOS, a real Mac is not', () => {
    expect(
      detectVanGpsPlatform({ userAgent: IPADOS_UA, maxTouchPoints: 5 }).platform,
    ).toBe('ios');
    expect(
      detectVanGpsPlatform({ userAgent: IPADOS_UA, maxTouchPoints: 0 }).platform,
    ).toBe('other');
  });

  it('Android stays Android', () => {
    expect(detectVanGpsPlatform({ userAgent: ANDROID_UA }).platform).toBe('android');
  });

  it('step keys: iOS gets Safari steps, Android keeps its three', () => {
    expect(vanGpsStepKeys({ platform: 'ios', standalone: true })).toEqual([
      's13',
      's14',
      's15',
      's16',
      's9',
    ]);
    expect(vanGpsStepKeys({ platform: 'android', standalone: false })).toEqual([
      's7',
      's8',
      's9',
    ]);
  });
});

describe('VanGpsMandatoryModal steps', () => {
  it('on iPhone shows Safari steps and no Android notification-shade step', () => {
    setUserAgent(IPHONE_UA, 5);
    render(
      <VanGpsMandatoryModal open onClose={() => {}} onRetry={() => {}} />,
    );
    expect(screen.getByText(/افتح الموقع في Safari/)).toBeTruthy();
    expect(screen.getByText(/خدمات الموقع/)).toBeTruthy();
    expect(screen.getByText(/امسح الاختصار/)).toBeTruthy();
    expect(screen.queryByText(/شريط الإشعارات/)).toBeNull();
  });

  it('on Android keeps the notification-shade steps and no Safari steps', () => {
    setUserAgent(ANDROID_UA, 5);
    render(
      <VanGpsMandatoryModal open onClose={() => {}} onRetry={() => {}} />,
    );
    expect(screen.getByText(/شريط الإشعارات/)).toBeTruthy();
    expect(screen.queryByText(/افتح الموقع في Safari/)).toBeNull();
  });
});

describe('VanGpsMandatoryModal heading', () => {
  it.each([
    ['timeout', 'لم تصل إشارة الموقع في الوقت المحدد'],
    ['denied', 'إذن الموقع مرفوض لهذا التطبيق'],
    ['unavailable', 'تعذر تحديد الموقع على هذا الجهاز'],
  ] as const)('names the real reason (%s) instead of a switched-off GPS', (reason, heading) => {
    render(<VanGpsMandatoryModal open onClose={() => {}} onRetry={() => {}} reason={reason} />);
    expect(screen.getByText(heading)).toBeTruthy();
    expect(screen.queryByText(/مقفولة/)).toBeNull();
  });
});

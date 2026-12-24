/*
 * WHAT THIS PINS (INV-VAN-APK-DOWNLOAD-BANNER, 2026-12-24 owner):
 * - Android browser on /van-sales (login + rep screens) sees
 *   «نزل تطبيق المندوب» linking the stable /downloads URL.
 * - Inside the APK (native bridge / shell) never shows.
 * - iOS and desktop never show. Dismissal is remembered.
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  VanApkDownloadBanner,
  VAN_APK_DOWNLOAD_URL,
  VAN_APK_BANNER_DISMISSED_KEY,
  shouldShowVanApkBanner,
} from './VanApkDownloadBanner';

const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
const IOS_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function setUserAgent(ua: string) {
  Object.defineProperty(window.navigator, 'userAgent', { value: ua, configurable: true });
}

describe('VanApkDownloadBanner (INV-VAN-APK-DOWNLOAD-BANNER)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete (window as any).VanPrinter;
    delete (window as any).Capacitor;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('pure gate: Android browser only', () => {
    expect(shouldShowVanApkBanner(ANDROID_UA, { nativeBridge: false, dismissed: false })).toBe(true);
    expect(shouldShowVanApkBanner(ANDROID_UA, { nativeBridge: true, dismissed: false })).toBe(false);
    expect(shouldShowVanApkBanner(ANDROID_UA, { nativeBridge: false, dismissed: true })).toBe(false);
    expect(shouldShowVanApkBanner(IOS_UA, { nativeBridge: false, dismissed: false })).toBe(false);
    expect(shouldShowVanApkBanner(DESKTOP_UA, { nativeBridge: false, dismissed: false })).toBe(false);
  });

  it('shows on Android browser with the stable download link', () => {
    setUserAgent(ANDROID_UA);
    render(<VanApkDownloadBanner />);
    const link = screen.getByTestId('van-apk-download-link');
    expect(link.textContent).toContain('نزل تطبيق المندوب');
    expect(link.getAttribute('href')).toBe(VAN_APK_DOWNLOAD_URL);
    expect(VAN_APK_DOWNLOAD_URL).toBe('/downloads/zsystems-van-rep.apk');
  });

  it('never shows inside the APK native bridge', () => {
    setUserAgent(ANDROID_UA);
    (window as any).VanPrinter = { isVanRepOnly: () => true };
    render(<VanApkDownloadBanner />);
    expect(screen.queryByTestId('van-apk-download-banner')).toBeNull();
  });

  it('never shows on iOS or desktop', () => {
    setUserAgent(IOS_UA);
    const { unmount } = render(<VanApkDownloadBanner />);
    expect(screen.queryByTestId('van-apk-download-banner')).toBeNull();
    unmount();
    setUserAgent(DESKTOP_UA);
    render(<VanApkDownloadBanner />);
    expect(screen.queryByTestId('van-apk-download-banner')).toBeNull();
  });

  it('dismissal is remembered on the device', () => {
    setUserAgent(ANDROID_UA);
    const { unmount } = render(<VanApkDownloadBanner />);
    fireEvent.click(screen.getByTestId('van-apk-banner-dismiss'));
    expect(screen.queryByTestId('van-apk-download-banner')).toBeNull();
    expect(window.localStorage.getItem(VAN_APK_BANNER_DISMISSED_KEY)).toBe('1');
    unmount();
    render(<VanApkDownloadBanner />);
    expect(screen.queryByTestId('van-apk-download-banner')).toBeNull();
  });
});

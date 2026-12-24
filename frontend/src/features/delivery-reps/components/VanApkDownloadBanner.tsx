import React, { useState } from 'react';
import { DownloadIcon, XIcon } from '@/shared/components/icons/AppIcons';
import { isVanRepShell } from '@/lib/van-rep-shell';

/*
 * INV-VAN-APK-DOWNLOAD-BANNER (2026-12-24, owner): a rep who opens
 * /van-sales from an Android BROWSER is offered the dedicated rep
 * app («نزل تطبيق المندوب») at the stable download URL. Inside the
 * APK itself (native VanPrinter bridge / van-rep shell marker /
 * Capacitor native) the banner never shows — he already has the
 * app. iOS and desktop never see it. Dismissal is remembered on
 * the device. The APK file itself is published by the
 * build-van-rep-apk workflow to the server downloads area and
 * restored into every deploy (see oracle-remote.sh), so the URL
 * never changes between versions.
 */
export const VAN_APK_DOWNLOAD_URL = '/downloads/zsystems-van-rep.apk';
export const VAN_APK_BANNER_DISMISSED_KEY = 'zs_van_apk_banner_dismissed';

export function shouldShowVanApkBanner(
  userAgent: string,
  opts: { nativeBridge: boolean; dismissed: boolean },
): boolean {
  if (opts.nativeBridge || opts.dismissed) return false;
  if (/iPhone|iPad|iPod/i.test(userAgent)) return false;
  return /Android/i.test(userAgent);
}

function hasNativeAppBridge(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (isVanRepShell()) return true;
    const w = window as unknown as {
      VanPrinter?: { isVanRepOnly?: () => boolean };
      Capacitor?: { isNativePlatform?: () => boolean };
    };
    if (typeof w.VanPrinter?.isVanRepOnly === 'function' && w.VanPrinter.isVanRepOnly() === true) return true;
    if (typeof w.Capacitor?.isNativePlatform === 'function' && w.Capacitor.isNativePlatform() === true) return true;
    return false;
  } catch {
    return false;
  }
}

export const VanApkDownloadBanner: React.FC = () => {
  const [visible, setVisible] = useState(() => {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
    let dismissed = false;
    try {
      dismissed = window.localStorage.getItem(VAN_APK_BANNER_DISMISSED_KEY) === '1';
    } catch {
      dismissed = false;
    }
    return shouldShowVanApkBanner(navigator.userAgent || '', {
      nativeBridge: hasNativeAppBridge(),
      dismissed,
    });
  });

  if (!visible) return null;

  const dismiss = () => {
    try {
      window.localStorage.setItem(VAN_APK_BANNER_DISMISSED_KEY, '1');
    } catch {
      // Storage unavailable: hide for this session only.
    }
    setVisible(false);
  };

  return (
    <div
      dir="rtl"
      data-testid="van-apk-download-banner"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        maxWidth: '100%',
        overflow: 'hidden',
        backgroundColor: '#170e5e',
        color: '#ffffff',
        borderRadius: '12px',
        padding: '10px 12px',
        margin: '10px 12px 0',
        boxSizing: 'border-box',
      }}
    >
      <span style={{ flexShrink: 0, display: "inline-flex" }}><DownloadIcon size={18} color="#ffffff" /></span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: '13px', fontWeight: 800, lineHeight: 1.35, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>تطبيق المندوب لأندرويد</div>
        <div style={{ fontSize: '11px', opacity: 0.85, lineHeight: 1.35, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>أسرع، وبيشتغل بدون إنترنت</div>
      </div>
      <a
        href={VAN_APK_DOWNLOAD_URL}
        download
        data-testid="van-apk-download-link"
        style={{
          backgroundColor: '#ffffff',
          color: '#170e5e',
          borderRadius: '8px',
          padding: '7px 10px',
          fontSize: '12px',
          fontWeight: 800,
          textDecoration: 'none',
          whiteSpace: 'nowrap',
          flexShrink: 0,
        }}
      >
        تنزيل
      </a>
      <button
        type="button"
        aria-label="إخفاء"
        data-testid="van-apk-banner-dismiss"
        onClick={dismiss}
        style={{
          background: 'none',
          border: 'none',
          color: '#ffffff',
          cursor: 'pointer',
          padding: '4px',
          display: 'inline-flex',
          flexShrink: 0,
        }}
      >
        <XIcon size={16} color="#ffffff" />
      </button>
    </div>
  );
};

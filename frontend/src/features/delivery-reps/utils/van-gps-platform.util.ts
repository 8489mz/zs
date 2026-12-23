/**
 * Platform detection for the van GPS-required dialog.
 *
 * Owner finding 2026-12-23: on iPhone the home-screen shortcut (a
 * standalone web app) denied geolocation while Safari itself allowed
 * it, and the dialog only showed Android steps (pull the notification
 * shade, tap the Location icon) which do not exist on iOS. iOS treats
 * the home-screen web app as a separate app whose location permission
 * does not inherit Safari's, so the fix steps differ per platform and
 * the dialog must pick them from the real device, never hardcode one
 * platform's steps for everyone.
 */

export type VanGpsPlatform = 'ios' | 'android' | 'other';

export interface VanGpsPlatformEnv {
  userAgent: string;
  maxTouchPoints?: number;
  /** True when running as an installed/home-screen web app. */
  standalone?: boolean;
}

export interface VanGpsPlatformInfo {
  platform: VanGpsPlatform;
  standalone: boolean;
}

export function detectVanGpsPlatform(env: VanGpsPlatformEnv): VanGpsPlatformInfo {
  const ua = env.userAgent || '';
  const standalone = env.standalone === true;
  // iPhone/iPod always say so; iPadOS 13+ Safari reports a Macintosh
  // user agent but keeps touch points, which a real Mac does not.
  const isIos =
    /iPhone|iPad|iPod/i.test(ua) ||
    (/Macintosh/i.test(ua) && (env.maxTouchPoints ?? 0) > 1);
  if (isIos) return { platform: 'ios', standalone };
  if (/Android/i.test(ua)) return { platform: 'android', standalone };
  return { platform: 'other', standalone };
}

export function currentVanGpsPlatform(): VanGpsPlatformInfo {
  if (typeof navigator === 'undefined') {
    return { platform: 'other', standalone: false };
  }
  const standalone =
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    (typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches);
  return detectVanGpsPlatform({
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    standalone,
  });
}

/**
 * Translation-key suffixes (under delivery_reps.van_gps_mandatory_modal)
 * for the fix steps of one platform, in display order. Android keeps
 * the original three steps; iOS gets the Safari/home-screen steps;
 * anything else falls back to the generic Android wording, which at
 * least names the browser Allow prompt. The retry step (s9) closes
 * every list.
 */
export function vanGpsStepKeys(info: VanGpsPlatformInfo): string[] {
  if (info.platform === 'ios') {
    return ['s13', 's14', 's15', 's16', 's9'];
  }
  return ['s7', 's8', 's9'];
}

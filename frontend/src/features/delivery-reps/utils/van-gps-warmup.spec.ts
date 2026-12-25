import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureVanGps, clearVanGpsCache, readVanGps } from './van-gps-cache';
import { startVanGpsWarmup, useVanGpsWarmup } from './van-gps-warmup';

const ANDROID_7_UA =
  'Mozilla/5.0 (Linux; Android 7.1.1; V2_PRO; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0 Mobile Safari/537.36';
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

const originalGeo = navigator.geolocation;
const originalUserAgent = navigator.userAgent;
const position = (latitude: number, longitude: number) => ({ coords: { latitude, longitude } }) as GeolocationPosition;

function define(target: object, name: string, value: unknown) {
  Object.defineProperty(target, name, { configurable: true, value });
}

describe('Android GPS warm-up', () => {
  const watchPosition = vi.fn<Geolocation['watchPosition']>();
  const clearWatch = vi.fn();
  const getCurrentPosition = vi.fn<Geolocation['getCurrentPosition']>();
  const setHidden = (hidden: boolean) => {
    define(document, 'hidden', hidden);
    document.dispatchEvent(new Event('visibilitychange'));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    watchPosition.mockReturnValue(7);
    define(navigator, 'geolocation', { watchPosition, clearWatch, getCurrentPosition });
    clearVanGpsCache();
  });

  afterEach(() => {
    clearVanGpsCache();
    define(navigator, 'geolocation', originalGeo);
    define(navigator, 'userAgent', originalUserAgent);
    define(document, 'hidden', false);
  });

  it('keeps one high-accuracy watch, so the satellites lock before the rep taps', async () => {
    const stop = startVanGpsWarmup();
    expect(watchPosition).toHaveBeenCalledTimes(1);
    expect(watchPosition.mock.calls[0][2]).toMatchObject({ enableHighAccuracy: true });

    watchPosition.mock.calls[0][0](position(31.25, 32.3));
    expect(readVanGps()).toEqual({ lat: 31.25, lng: 32.3 });

    // Starting the visit uses that lock without another device request.
    expect(await captureVanGps({ freshCacheMs: 120_000 })).toEqual({ lat: 31.25, lng: 32.3, source: 'cache' });
    expect(getCurrentPosition).not.toHaveBeenCalled();
    stop();
    expect(clearWatch).toHaveBeenCalledWith(7);
  });

  it('stops while the app is hidden and resumes when it returns', () => {
    const stop = startVanGpsWarmup();
    setHidden(true);
    expect(clearWatch).toHaveBeenCalledTimes(1);
    setHidden(false);
    expect(watchPosition).toHaveBeenCalledTimes(2);
    stop();
    setHidden(false);
    expect(watchPosition).toHaveBeenCalledTimes(2);
  });

  it('stops on a refused permission and asks again after the rep returns from settings', () => {
    const stop = startVanGpsWarmup();
    watchPosition.mock.calls[0][1]?.({ code: 1 } as GeolocationPositionError);
    expect(clearWatch).toHaveBeenCalledTimes(1);
    setHidden(false);
    expect(watchPosition).toHaveBeenCalledTimes(2);
    stop();
  });

  it('runs only on Android with an open trip', () => {
    define(navigator, 'userAgent', ANDROID_7_UA);
    const { rerender, unmount } = renderHook(({ open }) => useVanGpsWarmup(open), { initialProps: { open: false } });
    expect(watchPosition).not.toHaveBeenCalled();
    rerender({ open: true });
    expect(watchPosition).toHaveBeenCalledTimes(1);
    unmount();
    expect(clearWatch).toHaveBeenCalledTimes(1);

    define(navigator, 'userAgent', IPHONE_UA);
    renderHook(() => useVanGpsWarmup(true));
    expect(watchPosition).toHaveBeenCalledTimes(1);
  });

  it('visit start uses the warm-up, a long satellite wait, and reports the reason', () => {
    const source = readFileSync(
      join(process.cwd(), 'src/features/delivery-reps/pages/van-sales-mobile/useVanVisit.tsx'),
      'utf8',
    );
    expect(source).toContain('useVanGpsWarmup(Boolean(data?.trip?.id))');
    expect(source).toMatch(/highAccuracyTimeoutMs: 26_000/);
    expect(source).toMatch(/freshCacheMs: 120_000/);
    expect(source).toContain('reason={gpsBlockedInfo?.reason}');
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureVanGps,
  clearVanGpsCache,
  formatGpsMissingReasonAr,
  readVanGps,
  requestVanGps,
  storeVanGps,
} from './van-gps-cache';

describe('van-gps-cache (Sunmi low-accuracy-first + fallback chain)', () => {
  const originalGeo = navigator.geolocation;

  beforeEach(() => {
    clearVanGpsCache();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    clearVanGpsCache();
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: originalGeo,
    });
  });

  it('tries low-accuracy/network fix first (Sunmi indoor rule) and succeeds without waiting on high-accuracy', async () => {
    const calls: boolean[] = [];
    const getCurrentPosition = vi.fn(
      (onSuccess: PositionCallback, _onError: PositionErrorCallback, opts?: PositionOptions) => {
        calls.push(Boolean(opts?.enableHighAccuracy));
        onSuccess({ coords: { latitude: 31.261234, longitude: 32.304567 } } as GeolocationPosition);
      },
    );
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: { getCurrentPosition },
    });

    const res = await captureVanGps();
    expect(calls).toEqual([false]);
    expect(res).toEqual({ lat: 31.261234, lng: 32.304567, source: 'coarse' });
    expect(res.missingReason).toBeUndefined();
    expect(readVanGps()).toEqual({ lat: 31.261234, lng: 32.304567 });
  });

  it('falls back to high-accuracy when low-accuracy times out', async () => {
    const getCurrentPosition = vi.fn(
      (onSuccess: PositionCallback, onError: PositionErrorCallback, opts?: PositionOptions) => {
        if (!opts?.enableHighAccuracy) {
          onError({ code: 3, message: 'Timeout' } as GeolocationPositionError);
        } else {
          onSuccess({ coords: { latitude: 31.262, longitude: 32.305 } } as GeolocationPosition);
        }
      },
    );
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: { getCurrentPosition },
    });

    const res = await captureVanGps();
    expect(res).toEqual({ lat: 31.262, lng: 32.305, source: 'fresh' });
    expect(res.missingReason).toBeUndefined();
    expect(getCurrentPosition).toHaveBeenCalledTimes(2);
  });

  it('falls back to active visit check-in coordinates when both geolocation attempts time out', async () => {
    const getCurrentPosition = vi.fn(
      (_ok: PositionCallback, onError: PositionErrorCallback) => {
        onError({ code: 3, message: 'Timeout' } as GeolocationPositionError);
      },
    );
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: { getCurrentPosition },
    });

    const res = await captureVanGps({
      fallbackCoords: { lat: 31.259, lng: 32.299 },
    });
    expect(res).toEqual({ lat: 31.259, lng: 32.299, source: 'visit' });
    expect(res.missingReason).toBeUndefined();
  });

  it('preserves GPS in memory even when localStorage throws and requestVanGps returns cached fix immediately', async () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    storeVanGps(30.0444, 31.2357);
    expect(spy).toHaveBeenCalled();
    expect(readVanGps()).toEqual({ lat: 30.0444, lng: 31.2357 });
    expect(await requestVanGps()).toEqual({ lat: 30.0444, lng: 31.2357 });
  });

  it('returns one honest missingReason when permission is denied and no fallback exists', async () => {
    const getCurrentPosition = vi.fn(
      (_ok: PositionCallback, onError: PositionErrorCallback) => {
        onError({ code: 1, message: 'Permission denied' } as GeolocationPositionError);
      },
    );
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: { getCurrentPosition },
    });

    const res = await captureVanGps();
    expect(res.lat).toBeUndefined();
    expect(res.lng).toBeUndefined();
    expect(res.missingReason).toBe('denied');
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(formatGpsMissingReasonAr(res.missingReason)).toBe('الإذن مرفوض');
    expect(formatGpsMissingReasonAr('timeout')).toBe('انتهت مهلة الالتقاط');
    expect(formatGpsMissingReasonAr('unavailable')).toBe('الموقع غير متاح');
  });

  it('reports the reason of the last attempt, and ignores a warm fix older than freshCacheMs', async () => {
    const getCurrentPosition = vi.fn(
      (_ok: PositionCallback, onError: PositionErrorCallback, opts?: PositionOptions) => {
        onError({ code: opts?.enableHighAccuracy ? 3 : 2 } as GeolocationPositionError);
      },
    );
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: { getCurrentPosition },
    });
    expect((await captureVanGps()).missingReason).toBe('timeout');

    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 121_000);
    storeVanGps(31.2, 32.2);
    clock.mockReturnValue(now);
    getCurrentPosition.mockClear();
    await captureVanGps({ freshCacheMs: 120_000 });
    expect(getCurrentPosition).toHaveBeenCalledTimes(2);
  });
});

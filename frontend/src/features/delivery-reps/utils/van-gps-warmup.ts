import { useEffect } from 'react';
import { storeVanGps } from './van-gps-cache';
import { currentVanGpsPlatform } from './van-gps-platform.util';

/*
 * Keeps the Android location hardware warm while a van trip is open.
 *
 * Owner finding 2026-12-25 (Android 7 APK): permission granted and the
 * GPS icon showing, yet every visit start failed. The Android WebView
 * reads the system location service directly; a low-accuracy request
 * there asks the network only, so the satellites had just the few
 * seconds of the second attempt to lock from cold. A lock obtained
 * between shops is now ready before the rep taps.
 */
const STORE_EVERY_MS = 5_000;

export function startVanGpsWarmup(): () => void {
  if (typeof navigator === 'undefined' || !navigator.geolocation?.watchPosition) return () => {};
  let watchId: number | null = null;
  let lastStoredAt = 0;

  const stop = () => {
    if (watchId === null) return;
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
  };
  const start = () => {
    if (watchId !== null) return;
    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (Date.now() - lastStoredAt < STORE_EVERY_MS) return;
        lastStoredAt = Date.now();
        storeVanGps(pos.coords.latitude, pos.coords.longitude);
      },
      (err) => {
        // Refused: retried when the rep returns from the settings screen.
        if (err.code === 1) stop();
      },
      { enableHighAccuracy: true, maximumAge: 30_000 },
    );
  };
  const followVisibility = () => (document.hidden ? stop() : start());

  followVisibility();
  document.addEventListener('visibilitychange', followVisibility);
  return () => {
    document.removeEventListener('visibilitychange', followVisibility);
    stop();
  };
}

/** Android only: iOS already answers from Wi-Fi and cell towers. */
export function useVanGpsWarmup(tripOpen: boolean): void {
  useEffect(() => {
    if (!tripOpen || currentVanGpsPlatform().platform !== 'android') return;
    return startVanGpsWarmup();
  }, [tripOpen]);
}

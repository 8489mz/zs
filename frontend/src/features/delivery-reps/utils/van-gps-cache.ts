const KEY = 'zs_van_last_gps';
const MAX_AGE_MS = 30 * 60 * 1000;

export type VanGpsMissingReason = 'timeout' | 'denied' | 'unavailable';

export interface VanGpsPoint {
  lat: number;
  lng: number;
}

export interface VanGpsCaptureResult {
  lat?: number;
  lng?: number;
  source?: 'coarse' | 'fresh' | 'visit' | 'cache';
  missingReason?: VanGpsMissingReason;
}

let memoryLastGps: { lat: number; lng: number; at: number } | null = null;

function isValidPair(lat: unknown, lng: unknown): boolean {
  const nLat = Number(lat);
  const nLng = Number(lng);
  return (
    Number.isFinite(nLat) &&
    Number.isFinite(nLng) &&
    Math.abs(nLat) <= 90 &&
    Math.abs(nLng) <= 180 &&
    !(nLat === 0 && nLng === 0)
  );
}

export function storeVanGps(lat: number, lng: number) {
  if (!isValidPair(lat, lng)) return;
  const entry = {
    lat: Number(Number(lat).toFixed(6)),
    lng: Number(Number(lng).toFixed(6)),
    at: Date.now(),
  };
  memoryLastGps = entry;
  try {
    localStorage.setItem(KEY, JSON.stringify(entry));
  } catch {
    // Restricted storage / quota full: in-memory cache still preserves the fix.
  }
}

export function readVanGps(nowMs: number = Date.now(), maxAgeMs: number = MAX_AGE_MS): VanGpsPoint | null {
  if (memoryLastGps && nowMs - memoryLastGps.at <= maxAgeMs && isValidPair(memoryLastGps.lat, memoryLastGps.lng)) {
    return { lat: memoryLastGps.lat, lng: memoryLastGps.lng };
  }
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (!raw || nowMs - Number(raw.at) > maxAgeMs) return null;
    if (!isValidPair(raw.lat, raw.lng)) return null;
    return { lat: Number(raw.lat), lng: Number(raw.lng) };
  } catch {
    return null;
  }
}

/** Test helper to clear the in-memory GPS mirror alongside localStorage. */
export function clearVanGpsCache() {
  memoryLastGps = null;
  try {
    localStorage.removeItem(KEY);
  } catch {}
}

function getCurrentPositionAsync(options: PositionOptions): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, options);
  });
}

function errorCodeToMissingReason(err: unknown): VanGpsMissingReason {
  const code = Number((err as { code?: unknown } | null)?.code);
  if (code === 1) return 'denied';
  if (code === 2) return 'unavailable';
  return 'timeout';
}

// INV-VAN-GPS-SUNMI-LOW-ACCURACY-FIRST: Sunmi indoors times out on
// high-accuracy-only fixes. Try network/low accuracy FIRST (fast indoors),
// then high accuracy (never retrying after explicit permission denial),
// then active-visit coordinates, then recent stored GPS cache.
// Only if all 4 fail: return ONE single honest `missingReason`.
export async function captureVanGps(options?: {
  fallbackCoords?: VanGpsPoint | null;
  coarseTimeoutMs?: number;
  highAccuracyTimeoutMs?: number;
  allowCacheFallback?: boolean;
  /** Accept a fix stored this recently (e.g. by the Android warm-up) without asking the device again. */
  freshCacheMs?: number;
}): Promise<VanGpsCaptureResult> {
  const fallback = options?.fallbackCoords;
  const hasFallback = fallback != null && isValidPair(fallback.lat, fallback.lng);
  const allowCache = options?.allowCacheFallback !== false;

  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    if (hasFallback) {
      return { lat: Number(fallback!.lat), lng: Number(fallback!.lng), source: 'visit' };
    }
    const cached = allowCache ? readVanGps() : null;
    if (cached) return { lat: cached.lat, lng: cached.lng, source: 'cache' };
    return { missingReason: 'unavailable' };
  }

  const warm = options?.freshCacheMs ? readVanGps(Date.now(), options.freshCacheMs) : null;
  if (warm) return { lat: warm.lat, lng: warm.lng, source: 'cache' };

  let primaryReason: VanGpsMissingReason = 'timeout';
  // 1. Low-accuracy / network fix first (Sunmi & concrete-roof shops lock fast).
  try {
    const pos = await getCurrentPositionAsync({
      enableHighAccuracy: false,
      timeout: options?.coarseTimeoutMs ?? 4000,
      maximumAge: 120_000,
    });
    if (isValidPair(pos.coords.latitude, pos.coords.longitude)) {
      const lat = Number(pos.coords.latitude.toFixed(6));
      const lng = Number(pos.coords.longitude.toFixed(6));
      storeVanGps(lat, lng);
      return { lat, lng, source: 'coarse' };
    }
  } catch (err) {
    primaryReason = errorCodeToMissingReason(err);
  }

  // 2. High-accuracy satellite fix when low-accuracy timed out / unavailable.
  if (primaryReason !== 'denied') {
    try {
      const pos = await getCurrentPositionAsync({
        enableHighAccuracy: true,
        timeout: options?.highAccuracyTimeoutMs ?? 6000,
        maximumAge: 120_000,
      });
      if (isValidPair(pos.coords.latitude, pos.coords.longitude)) {
        const lat = Number(pos.coords.latitude.toFixed(6));
        const lng = Number(pos.coords.longitude.toFixed(6));
        storeVanGps(lat, lng);
        return { lat, lng, source: 'fresh' };
      }
    } catch (err) {
      // The last attempt asked every source, so its reason is the true one.
      primaryReason = errorCodeToMissingReason(err);
    }
  }

  // 3. Active visit check-in coordinates (captured at the same shop).
  if (hasFallback) {
    const lat = Number(Number(fallback!.lat).toFixed(6));
    const lng = Number(Number(fallback!.lng).toFixed(6));
    storeVanGps(lat, lng);
    return { lat, lng, source: 'visit' };
  }

  // 4. Recent stored GPS fix (<= 30 min in memory/localStorage).
  if (allowCache) {
    const cached = readVanGps();
    if (cached) return { lat: cached.lat, lng: cached.lng, source: 'cache' };
  }

  return { missingReason: primaryReason };
}

// INV-VAN-GPS-SUNMI-LOW-ACCURACY-FIRST: preserved public helper for callers
// expecting a nullable coordinate fix with instant cache hit first.
export async function requestVanGps(): Promise<VanGpsPoint | null> {
  const cached = readVanGps();
  if (cached) return cached;
  const res = await captureVanGps({ coarseTimeoutMs: 4000, highAccuracyTimeoutMs: 8000 });
  return res.lat != null && res.lng != null ? { lat: res.lat, lng: res.lng } : null;
}

export function formatGpsMissingReasonAr(reason: string | null | undefined): string | null {
  if (!reason) return null;
  if (reason === 'timeout') return 'انتهت مهلة الالتقاط';
  if (reason === 'denied') return 'الإذن مرفوض';
  if (reason === 'unavailable') return 'الموقع غير متاح';
  return reason;
}

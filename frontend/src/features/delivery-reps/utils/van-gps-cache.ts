const KEY = 'zs_van_last_gps';
const MAX_AGE_MS = 30 * 60 * 1000;
export function storeVanGps(lat: number, lng: number) {
  try { localStorage.setItem(KEY, JSON.stringify({ lat, lng, at: Date.now() })); } catch {}
}
export function readVanGps(): { lat: number; lng: number } | null {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (!raw || Date.now() - Number(raw.at) > MAX_AGE_MS) return null;
    const lat = Number(raw.lat); const lng = Number(raw.lng);
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  } catch { return null; }
}

// INV-VAN-GPS-SUNMI-LOW-ACCURACY-FIRST: Sunmi indoors times out on
// high-accuracy-only fixes. A recent cached fix wins instantly;
// otherwise try network/low accuracy first (fast indoors), then
// high accuracy. Never blocks longer than the old single attempt.
export async function requestVanGps(): Promise<{ lat: number; lng: number } | null> {
  const cached = readVanGps();
  if (cached) return cached;
  if (typeof navigator === 'undefined' || !navigator.geolocation) return null;
  const attempt = (opts: PositionOptions) =>
    new Promise<{ lat: number; lng: number } | null>((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          storeVanGps(pos.coords.latitude, pos.coords.longitude);
          resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        },
        () => resolve(null),
        opts,
      );
    });
  return (
    (await attempt({ timeout: 4000, enableHighAccuracy: false, maximumAge: 120000 })) ||
    (await attempt({ timeout: 8000, enableHighAccuracy: true, maximumAge: 120000 })) ||
    readVanGps()
  );
}

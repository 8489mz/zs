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

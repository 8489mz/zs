import { getSettingsSnapshot } from "@/shared/settings-snapshot-store";

/*
 * Van device-clock correction (owner, 2026-12-25: rep Android clock
 * 2h behind — trip opened 09:00 real, screen showed 07:00).
 *
 * The server instant is always right (opened_at = NOW()); the phone
 * was wrong twice over: (1) displays formatted server instants in the
 * DEVICE timezone, (2) offline stamps came from the device clock.
 *
 * One stored anchor fixes both: every login / active-trip / trip-open
 * response carries serverTime + tenant timezone; we persist
 * { timezone, offsetMs = server - device } in localStorage. Displays
 * format with timeZone = tenant zone, and correctedNow() = device
 * clock + offset, so an offline sale made on a 2h-slow phone is
 * stamped at the real instant. The offset survives close/reopen
 * offline (localStorage), exactly like the persisted driver session.
 */

export const VAN_CLOCK_STORAGE_KEY = "zs_van_clock";
export const VAN_CLOCK_FALLBACK_TIMEZONE = "Africa/Cairo";
/** Skew beyond this many minutes warns the rep and records radar. */
export const VAN_CLOCK_SKEW_THRESHOLD_MINUTES = 5;

export interface VanClockAnchor {
  timezone: string;
  /** server epoch - device epoch at anchor time. */
  offsetMs: number;
}

export interface VanClockResponse {
  serverTime?: string | null;
  timezone?: string | null;
  serverTimezone?: string | null;
  clockSkewMinutes?: number | null;
}

export function isValidVanTimezone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz.trim()) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

function readAnchor(): VanClockAnchor | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(VAN_CLOCK_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<VanClockAnchor>;
    if (!isValidVanTimezone(parsed.timezone)) return null;
    const offsetMs = Number(parsed.offsetMs);
    if (!Number.isFinite(offsetMs)) return null;
    return { timezone: String(parsed.timezone).trim(), offsetMs };
  } catch {
    return null;
  }
}

/**
 * Tenant timezone for van displays: an explicit response timezone
 * wins (admin screens), then the stored rep anchor, then the loaded
 * settings snapshot (admin), then Africa/Cairo. Never the device zone.
 */
export function resolveVanTimezone(explicit?: string | null): string {
  if (isValidVanTimezone(explicit)) return String(explicit).trim();
  const anchor = readAnchor();
  if (anchor) return anchor.timezone;
  const settingsTz = (
    getSettingsSnapshot() as { timezone?: unknown } | undefined
  )?.timezone;
  if (isValidVanTimezone(settingsTz)) return String(settingsTz).trim();
  return VAN_CLOCK_FALLBACK_TIMEZONE;
}

export function getVanClockOffsetMs(): number {
  return readAnchor()?.offsetMs ?? 0;
}

/** Device clock corrected by the last server offset. */
export function correctedNow(deviceNowMs: number = Date.now()): Date {
  return new Date(deviceNowMs + getVanClockOffsetMs());
}

export function correctedNowIso(deviceNowMs: number = Date.now()): string {
  return correctedNow(deviceNowMs).toISOString();
}

/** Signed skew: positive = device clock ahead of the server. */
export function clockSkewMinutes(deviceMs: number, serverMs: number): number {
  return Math.round((deviceMs - serverMs) / 60000);
}

export function isClockSkewWarning(
  skewMinutes: number | null | undefined,
): boolean {
  return (
    skewMinutes != null &&
    Number.isFinite(skewMinutes) &&
    Math.abs(skewMinutes) > VAN_CLOCK_SKEW_THRESHOLD_MINUTES
  );
}

export function clockSkewWarningAr(skewMinutes: number): string {
  const abs = Math.abs(Math.round(skewMinutes));
  const direction = skewMinutes > 0 ? "متقدمة" : "متأخرة";
  return `ساعة التليفون مش مضبوطة (${direction} ${abs} دقيقة عن وقت الشركة). ضبط ساعة التليفون على التوقيت التلقائي من إعدادات التليفون عشان الرحلات والفواتير تتسجل بالوقت الصح.`;
}

/**
 * Store the anchor from a login / active-trip / trip-open response.
 * Returns the signed skew in minutes (server-reported when present,
 * else computed from serverTime vs the device clock), or null when
 * the response carried no usable server instant.
 */
export function applyVanClockResponse(
  response: VanClockResponse | null | undefined,
  deviceNowMs: number = Date.now(),
): number | null {
  if (!response) return null;
  const timezone = isValidVanTimezone(response.timezone)
    ? String(response.timezone).trim()
    : isValidVanTimezone(response.serverTimezone)
      ? String(response.serverTimezone).trim()
      : null;
  const serverMs = response.serverTime
    ? new Date(response.serverTime).getTime()
    : NaN;
  if (timezone && Number.isFinite(serverMs)) {
    try {
      if (typeof localStorage !== "undefined") {
        const anchor: VanClockAnchor = {
          timezone,
          offsetMs: serverMs - deviceNowMs,
        };
        localStorage.setItem(VAN_CLOCK_STORAGE_KEY, JSON.stringify(anchor));
      }
    } catch {
      // Storage full/blocked: displays still use the response zone
      // for this session via the explicit argument.
    }
  } else if (timezone) {
    // Zone-only refresh: keep the previous offset.
    try {
      if (typeof localStorage !== "undefined") {
        const anchor: VanClockAnchor = {
          timezone,
          offsetMs: getVanClockOffsetMs(),
        };
        localStorage.setItem(VAN_CLOCK_STORAGE_KEY, JSON.stringify(anchor));
      }
    } catch {
      // ignore
    }
  }
  if (
    response.clockSkewMinutes != null &&
    Number.isFinite(response.clockSkewMinutes)
  ) {
    return Number(response.clockSkewMinutes);
  }
  if (Number.isFinite(serverMs)) return clockSkewMinutes(deviceNowMs, serverMs);
  return null;
}

function toInstant(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** HH:mm-style time in the tenant zone (never the device zone). */
export function formatVanTime(
  value: string | Date | null | undefined,
  timezone?: string | null,
): string {
  const date = toInstant(value);
  if (!date) return "—";
  return date.toLocaleTimeString("ar-EG", {
    timeZone: resolveVanTimezone(timezone),
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Calendar date in the tenant zone. */
export function formatVanDate(
  value: string | Date | null | undefined,
  timezone?: string | null,
): string {
  const date = toInstant(value);
  if (!date) return "—";
  return date.toLocaleDateString("ar-EG", {
    timeZone: resolveVanTimezone(timezone),
  });
}

/** Date + time in the tenant zone (trip open/close rows). */
export function formatVanDateTime(
  value: string | Date | null | undefined,
  timezone?: string | null,
): string {
  const date = toInstant(value);
  if (!date) return "—";
  return date.toLocaleDateString("ar-EG", {
    timeZone: resolveVanTimezone(timezone),
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Tenant-zone calendar day (YYYY-MM-DD) of the corrected now —
 *  the supervisor visits date filter must open on the COMPANY day,
 *  not the viewing device's day. */
export function tenantTodayKey(timezone?: string | null, deviceNowMs: number = Date.now()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: resolveVanTimezone(timezone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(correctedNow(deviceNowMs));
  const get = (t: string) => parts.find((p) => p.type === t)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Real visit duration with seconds — never rounded to a fake
 *  "1 minute". Unknown (direct sale, no check-in) says so. */
export function formatVisitDurationAr(
  dwellTimeSeconds: number | null | undefined,
  dwellKnown: boolean | null | undefined,
  isStillOpen?: boolean,
): string {
  if (dwellKnown === false) return "بيع مباشر — بدون تسجيل وصول";
  const total = Math.max(0, Math.round(Number(dwellTimeSeconds || 0)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const body =
    h > 0
      ? `${h} ساعة ${m} دقيقة`
      : m > 0
        ? `${m} دقيقة ${sec} ثانية`
        : `${sec} ثانية`;
  return isStillOpen ? `${body} (جارية)` : body;
}

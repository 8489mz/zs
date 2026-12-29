import { AUDIT_EVENT_CODES } from '../../core/audit/audit.service';
import type { RecordVanSuspicionParams } from './services/van-fraud-radar.service';

/*
 * Device-clock skew check at rep login and trip open (owner
 * 2026-12-25: rep Android clock 2h behind — trip opened 09:00 real,
 * screen showed 07:00). The frontend sends its deviceTime; the
 * server compares it with its own clock. Beyond the threshold the
 * attempt is recorded on the fraud radar as DATE_CHANGE_ATTEMPT with
 * wasBlocked=false (login/trip-open still succeed — the rep is
 * warned to fix the phone clock, never locked out of his day), and
 * the response carries serverTime/timezone/clockSkewMinutes so the
 * phone can store the offset and correct offline stamps.
 */

export const VAN_CLOCK_SKEW_THRESHOLD_MINUTES = 5;

export interface VanClockSkew {
  /** Signed: positive = device clock ahead of the server. */
  clockSkewMinutes: number;
  exceedsThreshold: boolean;
}

/** Pure skew computation; null when deviceTime is absent/unparseable. */
export function computeVanClockSkew(deviceTime: unknown, serverNow: Date = new Date()): VanClockSkew | null {
  if (!deviceTime) return null;
  const deviceMs = deviceTime instanceof Date ? deviceTime.getTime() : new Date(String(deviceTime)).getTime();
  if (!Number.isFinite(deviceMs)) return null;
  const clockSkewMinutes = Math.round((deviceMs - serverNow.getTime()) / 60000);
  return {
    clockSkewMinutes,
    exceedsThreshold: Math.abs(clockSkewMinutes) > VAN_CLOCK_SKEW_THRESHOLD_MINUTES,
  };
}

export interface VanClockCheckResult {
  serverTime: string;
  timezone: string;
  clockSkewMinutes: number | null;
}

/**
 * Compare, record radar evidence when beyond threshold, and return
 * the clock fields every login/trip-open response carries. Radar
 * recording is best-effort: a radar failure never blocks the rep.
 */
export async function checkVanDeviceClock(params: {
  deviceTime?: unknown;
  timezone: string;
  context: 'login' | 'trip-open';
  tenantId: string;
  accountId?: string | null;
  repId: number;
  repName?: string;
  tripId?: number | null;
  recordSuspicionEvent?: ((p: RecordVanSuspicionParams) => Promise<unknown>) | null;
  serverNow?: Date;
}): Promise<VanClockCheckResult> {
  const serverNow = params.serverNow ?? new Date();
  const skew = computeVanClockSkew(params.deviceTime, serverNow);
  if (skew?.exceedsThreshold && params.recordSuspicionEvent) {
    const direction = skew.clockSkewMinutes > 0 ? 'متقدمة' : 'متأخرة';
    try {
      await params.recordSuspicionEvent({
        tenantId: params.tenantId,
        accountId: params.accountId ?? null,
        repId: params.repId,
        repName: params.repName,
        tripId: params.tripId ?? null,
        eventCode: AUDIT_EVENT_CODES.VAN_SUSPICION_DATE_CHANGE_ATTEMPT,
        severity: 'medium',
        titleAr: 'ساعة جهاز المندوب غير مضبوطة',
        detailsAr: `ساعة هاتف المندوب ${direction} بمقدار ${Math.abs(skew.clockSkewMinutes)} دقيقة عن توقيت الخادم عند ${params.context === 'login' ? 'تسجيل الدخول' : 'فتح الرحلة'}؛ تم تنبيه المندوب لضبط الساعة دون إيقاف العملية.`,
        wasBlocked: false,
        metadata: {
          context: params.context,
          clockSkewMinutes: skew.clockSkewMinutes,
          deviceTime: String(params.deviceTime),
          serverTime: serverNow.toISOString(),
          timezone: params.timezone,
        },
      });
    } catch {
      // Evidence recording must never block login or trip open.
    }
  }
  return {
    serverTime: serverNow.toISOString(),
    timezone: params.timezone,
    clockSkewMinutes: skew ? skew.clockSkewMinutes : null,
  };
}

import type { OwnerAlertSettingsModel } from './owner-alert-rules.engine';

/**
 * Pure scheduling logic for Owner Radar scheduled reports and smart operational alerts.
 * No I/O: decisions are derived from the tenant settings and the tenant-local clock only.
 */

export interface LocalClock {
  /** Tenant-local calendar day `YYYY-MM-DD`. */
  dateKey: string;
  /** Minutes since tenant-local midnight. */
  minutes: number;
  /** 0 = Sunday ... 6 = Saturday. */
  dow: number;
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function getLocalClock(date: Date, timeZone: string): LocalClock {
  const safe = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    }).formatToParts(safe);
  } catch {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    }).formatToParts(safe);
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '';
  const hour = Number(get('hour')) % 24;
  return {
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: hour * 60 + Number(get('minute')),
    dow: WEEKDAY_INDEX[get('weekday')] ?? 0,
  };
}

export function hhmmToMinutes(value: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!match) return 0;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** Adds whole days to a `YYYY-MM-DD` key (calendar arithmetic, tz independent). */
export function addDaysToDateKey(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const base = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  base.setUTCDate(base.getUTCDate() + days);
  const yy = String(base.getUTCFullYear()).padStart(4, '0');
  const mm = String(base.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(base.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export type ScheduledItemKind =
  | 'daily_digest'
  | 'morning_brief'
  | 'weekly_pulse'
  | 'late_shift_open'
  | 'zero_sale_gap'
  | 'stock_radar_am'
  | 'stock_radar_pm'
  | 'stock_zero_fast';

export interface DueScheduledItem {
  kind: ScheduledItemKind;
  /** Base dedupe key (one per tenant-local day / week anchor). Per-chat suffix is added at fan-out. */
  dedupeBase: string;
}

/** A missed target is still sent while within this window (server restarts / worker lag). */
export const REPORT_CATCH_UP_WINDOW_MINUTES = 180;

function reportDue(clock: LocalClock, targetHhmm: string): boolean {
  const delta = clock.minutes - hhmmToMinutes(targetHhmm);
  return delta >= 0 && delta < REPORT_CATCH_UP_WINDOW_MINUTES;
}

export function isWithinWorkingHours(settings: OwnerAlertSettingsModel, clock: LocalClock): boolean {
  if (!settings.workingDays.includes(clock.dow)) return false;
  return (
    clock.minutes >= hhmmToMinutes(settings.expectedOpenTime) && clock.minutes <= hhmmToMinutes(settings.workHoursEnd)
  );
}

/**
 * Items whose time has come. `late_shift_open` and `zero_sale_gap` are returned as *candidates*:
 * the scheduler still has to confirm them against live data (no shift opened / no sale since).
 */
export function computeDueScheduledItems(settings: OwnerAlertSettingsModel, clock: LocalClock): DueScheduledItem[] {
  if (!settings.enabled) return [];
  const due: DueScheduledItem[] = [];

  if (settings.dailyDigestEnabled && reportDue(clock, settings.dailyDigestTime)) {
    due.push({ kind: 'daily_digest', dedupeBase: `daily_digest:${clock.dateKey}` });
  }
  if (settings.morningBriefEnabled && reportDue(clock, settings.morningBriefTime)) {
    due.push({ kind: 'morning_brief', dedupeBase: `morning_brief:${clock.dateKey}` });
  }
  if (
    settings.weeklyPulseEnabled &&
    clock.dow === settings.weeklyPulseDay &&
    reportDue(clock, settings.weeklyPulseTime)
  ) {
    due.push({ kind: 'weekly_pulse', dedupeBase: `weekly_pulse:${clock.dateKey}` });
  }
  if (
    settings.lateShiftOpenEnabled &&
    settings.workingDays.includes(clock.dow) &&
    clock.minutes >= hhmmToMinutes(settings.expectedOpenTime) + settings.lateOpenGraceMinutes &&
    clock.minutes <= hhmmToMinutes(settings.workHoursEnd)
  ) {
    due.push({ kind: 'late_shift_open', dedupeBase: `late_shift_open:${clock.dateKey}` });
  }
  if (settings.zeroSaleGapEnabled && isWithinWorkingHours(settings, clock)) {
    due.push({ kind: 'zero_sale_gap', dedupeBase: `zero_sale_gap:${clock.dateKey}` });
  }
  const anyStockDigestEnabled =
    settings.stockReplenishAlertEnabled || settings.stockPurchaseAlertEnabled || settings.stockImminentAlertEnabled;
  if (anyStockDigestEnabled && settings.stockAlertTimeAm && reportDue(clock, settings.stockAlertTimeAm)) {
    due.push({ kind: 'stock_radar_am', dedupeBase: `stock_radar:${clock.dateKey}:am` });
  }
  if (anyStockDigestEnabled && settings.stockAlertTimePm && reportDue(clock, settings.stockAlertTimePm)) {
    due.push({ kind: 'stock_radar_pm', dedupeBase: `stock_radar:${clock.dateKey}:pm` });
  }
  if (settings.stockZeroFastAlertEnabled && isWithinWorkingHours(settings, clock)) {
    due.push({ kind: 'stock_zero_fast', dedupeBase: `stock_zero_fast:${clock.dateKey}` });
  }
  return due;
}

export interface ZeroGapDecision {
  shouldAlert: boolean;
  gapMinutes: number;
  /** Anchor timestamp: last sale since the shift opened, else the shift opening time. */
  anchorAt: Date;
  anchorIsLastSale: boolean;
  /** One alert per quiet period: a new sale moves the anchor and re-arms the alert (cooldown). */
  dedupeBase: string;
}

export function evaluateZeroSaleGap(
  shift: { shiftId: number; openedAt: Date; lastSaleAt: Date | null },
  thresholdMinutes: number,
  now: Date,
): ZeroGapDecision {
  const anchorAt =
    shift.lastSaleAt && shift.lastSaleAt.getTime() >= shift.openedAt.getTime() ? shift.lastSaleAt : shift.openedAt;
  const gapMinutes = Math.max(0, Math.floor((now.getTime() - anchorAt.getTime()) / 60_000));
  return {
    shouldAlert: gapMinutes >= Math.max(1, thresholdMinutes),
    gapMinutes,
    anchorAt,
    anchorIsLastSale: anchorAt === shift.lastSaleAt,
    dedupeBase: `zero_sale_gap:${shift.shiftId}:${anchorAt.getTime()}`,
  };
}

export const SCHEDULER_MIN_DELAY_MS = 30_000;
export const SCHEDULER_MAX_DELAY_MS = 5 * 60_000;
const ZERO_GAP_POLL_MS = 60_000;
export const STOCK_ZERO_FAST_POLL_MS = 30 * 60_000;

/**
 * How long until this tenant needs another look. Keeps the per-tick work tiny: a tenant whose next
 * report is hours away is not re-evaluated every 30 seconds. Capped at 5 minutes because settings can
 * change (the cap is the worst-case pick-up latency of an edit).
 */
export function computeNextCheckDelayMs(settings: OwnerAlertSettingsModel, clock: LocalClock): number {
  if (!settings.enabled) return SCHEDULER_MAX_DELAY_MS;
  let delayMs = SCHEDULER_MAX_DELAY_MS;

  if (settings.zeroSaleGapEnabled && isWithinWorkingHours(settings, clock)) {
    delayMs = Math.min(delayMs, ZERO_GAP_POLL_MS);
  }
  const anyStockDigestEnabled =
    settings.stockReplenishAlertEnabled || settings.stockPurchaseAlertEnabled || settings.stockImminentAlertEnabled;
  const targets: Array<{ enabled: boolean; hhmm: string; dayOk: boolean }> = [
    { enabled: settings.dailyDigestEnabled, hhmm: settings.dailyDigestTime, dayOk: true },
    { enabled: settings.morningBriefEnabled, hhmm: settings.morningBriefTime, dayOk: true },
    {
      enabled: settings.weeklyPulseEnabled,
      hhmm: settings.weeklyPulseTime,
      dayOk: clock.dow === settings.weeklyPulseDay,
    },
    {
      enabled: settings.lateShiftOpenEnabled,
      hhmm: settings.expectedOpenTime,
      dayOk: settings.workingDays.includes(clock.dow),
    },
    {
      enabled: anyStockDigestEnabled && Boolean(settings.stockAlertTimeAm),
      hhmm: settings.stockAlertTimeAm,
      dayOk: true,
    },
    {
      enabled: anyStockDigestEnabled && Boolean(settings.stockAlertTimePm),
      hhmm: settings.stockAlertTimePm || '15:00',
      dayOk: true,
    },
  ];
  for (const t of targets) {
    if (!t.enabled || !t.dayOk) continue;
    const untilMin = hhmmToMinutes(t.hhmm) - clock.minutes;
    if (untilMin > 0) delayMs = Math.min(delayMs, untilMin * 60_000);
    else if (untilMin > -REPORT_CATCH_UP_WINDOW_MINUTES) delayMs = Math.min(delayMs, 60_000);
  }
  return Math.max(SCHEDULER_MIN_DELAY_MS, delayMs);
}

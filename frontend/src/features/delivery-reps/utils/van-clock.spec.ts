import { beforeEach, describe, expect, it } from "vitest";
import {
  VAN_CLOCK_STORAGE_KEY,
  applyVanClockResponse,
  clockSkewMinutes,
  clockSkewWarningAr,
  correctedNow,
  formatVanDateTime,
  formatVanTime,
  formatVisitDurationAr,
  tenantTodayKey,
  isClockSkewWarning,
  resolveVanTimezone,
} from "./van-clock";

// Owner case 2026-12-25: rep Android clock 2h behind; trip opened at
// 09:00 Cairo real time showed 07:00. Server instant 07:00Z = 09:00
// Africa/Cairo (UTC+2 in December).
const SERVER_9AM_CAIRO = "2026-12-25T07:00:00.000Z";

describe("van-clock", () => {
  beforeEach(() => {
    localStorage.removeItem(VAN_CLOCK_STORAGE_KEY);
  });

  it("formats a server instant in the tenant timezone, not the device zone", () => {
    const rendered = formatVanTime(SERVER_9AM_CAIRO, "Africa/Cairo");
    // ar-EG hour digits: 09 صباحاً in Cairo, never 07.
    expect(rendered).toMatch(/٠٩|09/);
    expect(rendered).not.toMatch(/٠٧|07/);
    expect(formatVanDateTime(SERVER_9AM_CAIRO, "Africa/Cairo")).toContain("٢٥");
  });

  it("falls back to Africa/Cairo when no zone is stored or given", () => {
    expect(resolveVanTimezone()).toBe("Africa/Cairo");
    expect(resolveVanTimezone("Not/AZone")).toBe("Africa/Cairo");
    expect(resolveVanTimezone("Asia/Riyadh")).toBe("Asia/Riyadh");
  });

  it("stores the server offset and corrects a 2h-slow device clock", () => {
    const deviceNow = new Date("2026-12-25T05:00:00.000Z").getTime(); // phone reads 07:00 Cairo
    const skew = applyVanClockResponse(
      { serverTime: SERVER_9AM_CAIRO, timezone: "Africa/Cairo" },
      deviceNow,
    );
    expect(skew).toBe(-120);
    expect(resolveVanTimezone()).toBe("Africa/Cairo");
    // Ten device-minutes later the corrected instant is 09:10 Cairo.
    const corrected = correctedNow(deviceNow + 10 * 60000);
    expect(corrected.toISOString()).toBe("2026-12-25T07:10:00.000Z");
    expect(formatVanTime(corrected)).toMatch(/٠٩|09/);
  });

  it("prefers the server-reported skew and refreshes the anchor on active-trip shape", () => {
    const deviceNow = Date.now();
    const skew = applyVanClockResponse(
      {
        serverTime: new Date(deviceNow + 3600000).toISOString(),
        serverTimezone: "Africa/Cairo",
        clockSkewMinutes: -60,
      },
      deviceNow,
    );
    expect(skew).toBe(-60);
    expect(correctedNow(deviceNow).getTime()).toBe(deviceNow + 3600000);
  });

  it("skew threshold: warns only beyond 5 minutes either direction", () => {
    expect(clockSkewMinutes(0, 5 * 60000)).toBe(-5);
    expect(isClockSkewWarning(5)).toBe(false);
    expect(isClockSkewWarning(-5)).toBe(false);
    expect(isClockSkewWarning(6)).toBe(true);
    expect(isClockSkewWarning(-120)).toBe(true);
    expect(isClockSkewWarning(null)).toBe(false);
    expect(isClockSkewWarning(undefined)).toBe(false);
  });

  it("warning text tells the rep to fix the phone clock, with direction and minutes", () => {
    expect(clockSkewWarningAr(-120)).toContain("تفعيل التوقيت التلقائي");
    expect(clockSkewWarningAr(-120)).toContain("متأخرة بمقدار 120 دقيقة");
    expect(clockSkewWarningAr(30)).toContain("متقدمة بمقدار 30 دقيقة");
  });

  it("tenantTodayKey is the company day, corrected for device skew", () => {
    // Device clock 2h behind at 01:30 Cairo real (23:30Z prev day):
    // device day is yesterday, company day is today.
    const deviceNow = new Date("2026-12-24T21:30:00.000Z").getTime();
    applyVanClockResponse(
      { serverTime: "2026-12-24T23:30:00.000Z", timezone: "Africa/Cairo" },
      deviceNow,
    );
    expect(tenantTodayKey(undefined, deviceNow)).toBe("2026-12-25");
  });

  it("visit duration shows real seconds, never a rounded fake minute", () => {
    expect(formatVisitDurationAr(45, true)).toBe("45 ثانية");
    expect(formatVisitDurationAr(90, true)).toBe("1 دقيقة 30 ثانية");
    expect(formatVisitDurationAr(870, true)).toBe("14 دقيقة 30 ثانية");
    expect(formatVisitDurationAr(3725, true)).toBe("1 ساعة 2 دقيقة");
    expect(formatVisitDurationAr(125, true, true)).toContain("جارية");
    // Direct sale without check-in: unknown, not "1 دقيقة".
    expect(formatVisitDurationAr(0, false)).toContain("بدون تسجيل وصول");
    expect(formatVisitDurationAr(60, false)).not.toContain("1 دقيقة");
  });

  it("no anchor yet: correctedNow is the device clock (first login still pending)", () => {
    const deviceNow = new Date("2026-12-25T05:00:00.000Z").getTime();
    expect(correctedNow(deviceNow).getTime()).toBe(deviceNow);
    expect(applyVanClockResponse(null)).toBeNull();
    expect(applyVanClockResponse({})).toBeNull();
  });
});

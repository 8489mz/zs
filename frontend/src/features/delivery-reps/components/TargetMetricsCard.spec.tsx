/*
 * Owner 2026-12-25: ONE targets card only — bottom of اليومية, collapsed,
 * with the old خط السير live-counter design/info (remaining, required
 * daily, live commission) plus collection/visits. No counter on خط السير,
 * no second daily design, widget file deleted.
 */
import { readFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TargetMetricsCard } from "./TargetMetricsCard";
import type { VanActiveTripResponse } from "@/features/delivery-reps/api/van-sales.api";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: "ar" },
  }),
}));

const data = {
  targetMetrics: {
    periodMonth: "2026-12",
    targetAmount: 50000,
    actualSalesMTD: 4150,
    achievementRate: 8.3,
    remainingTarget: 45850,
    isTargetAchieved: false,
    totalDaysInMonth: 31,
    currentDayOfMonth: 25,
    remainingDaysTotal: 6,
    remainingWorkingDays: 6,
    requiredDailyTarget: 7642,
    excludedFridaysCount: 0,
    excludedHolidaysCount: 0,
    collectionTarget: 40000,
    actualCollectionsMTD: 3645,
    collectionAchievementRate: 9.1,
    isCollectionAchieved: false,
    visitsTarget: 150,
    actualVisitsMTD: 19,
    visitsAchievementRate: 12.7,
    isVisitsAchieved: false,
    totalCommissionEarned: 250,
    todaySales: 900,
    todayCollections: 700,
  },
} as unknown as VanActiveTripResponse;

describe("TargetMetricsCard placement", () => {
  it("collapsed shows route-design header only; expanded shows boxes + collection/visits", () => {
    const { rerender } = render(
      <TargetMetricsCard data={data} isTargetMetricsExpanded={false} setIsTargetMetricsExpanded={vi.fn()} />,
    );
    expect(screen.getByText("عداد التارجت والعمولة الحية")).toBeTruthy();
    expect(screen.getByText("12-2026")).toBeTruthy();
    expect(screen.queryByText(/المتبقي للهدف/)).toBeNull();
    expect(screen.queryByText(/أهداف الشهر/)).toBeNull();
    rerender(
      <TargetMetricsCard data={data} isTargetMetricsExpanded={true} setIsTargetMetricsExpanded={vi.fn()} />,
    );
    expect(screen.getByText(/المتبقي للهدف/)).toBeTruthy();
    expect(screen.getByText(/المطلوب يومياً/)).toBeTruthy();
    expect(screen.getByText(/العمولة المستحقة الحية/)).toBeTruthy();
    expect(screen.getByText("التحصيل")).toBeTruthy();
    expect(screen.getByText("الزيارات")).toBeTruthy();
  });

  it("route page carries no target counter; card renders after settle tab", () => {
    const toolbar = readFileSync(
      "src/features/delivery-reps/components/van-itinerary/van-itinerary-toolbar.tsx",
      "utf8",
    );
    expect(toolbar).not.toContain("VanLiveTargetBoosterWidget");
    expect(() =>
      readFileSync(
        "src/features/delivery-reps/components/VanLiveTargetBoosterWidget.tsx",
        "utf8",
      ),
    ).toThrow();
    const page = readFileSync(
      "src/features/delivery-reps/pages/VanSalesMobilePage.tsx",
      "utf8",
    );
    expect(page.indexOf("<TargetMetricsCard")).toBeGreaterThan(
      page.indexOf("<SettleTab"),
    );
    expect(page.match(/<TargetMetricsCard/g)).toHaveLength(1);
  });

  it("no supervisor target or hidden targets -> no card at all", () => {
    const zero = { targetMetrics: { ...data.targetMetrics, targetAmount: 0, collectionTarget: 0, visitsTarget: 0 } } as unknown as VanActiveTripResponse;
    const { container, rerender } = render(
      <TargetMetricsCard data={zero} isTargetMetricsExpanded={false} setIsTargetMetricsExpanded={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
    // Hidden by owner: backend sends targetMetrics undefined.
    rerender(<TargetMetricsCard data={{} as VanActiveTripResponse} isTargetMetricsExpanded={false} setIsTargetMetricsExpanded={vi.fn()} />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByText("التفاصيل")).toBeNull();
  });

  it("daily order: settlement first, pending deferred count after it", () => {
    const settle = readFileSync(
      "src/features/delivery-reps/pages/van-sales-mobile/useVanSettle.tsx",
      "utf8",
    );
    expect(settle.indexOf("<VanSettleTab")).toBeLessThan(settle.indexOf("<DeferredCountCard"));
  });
});

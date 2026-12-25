/*
 * Owner 2026-12-25: targets card belongs ONLY at the bottom of the
 * اليومية (settle) page, collapsed, with sales/collection/visits side
 * by side in ONE row — never as the live counter on خط السير.
 */
import { readFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TargetMetricsCard } from "./useVanTrip";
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
  },
} as unknown as VanActiveTripResponse;

describe("TargetMetricsCard placement", () => {
  it("collapsed metrics sit side by side in one flex row", () => {
    render(
      <TargetMetricsCard
        data={data}
        isTargetMetricsExpanded={false}
        setIsTargetMetricsExpanded={vi.fn()}
      />,
    );
    expect(screen.getByText("أهداف الشهر (12-2026)")).toBeTruthy();
    const sales = screen.getByText("المبيعات");
    const row = sales.parentElement?.parentElement as HTMLElement;
    expect(row.style.display).toBe("flex");
    expect(row.style.flexDirection).toBe("row");
    expect(row.style.flexWrap).toBe("nowrap");
    expect(row.textContent).toContain("التحصيل");
    expect(row.textContent).toContain("الزيارات");
  });

  it("route page carries no target counter; card renders after settle tab", () => {
    const toolbar = readFileSync(
      "src/features/delivery-reps/components/van-itinerary/van-itinerary-toolbar.tsx",
      "utf8",
    );
    expect(toolbar).not.toContain("VanLiveTargetBoosterWidget");
    const page = readFileSync(
      "src/features/delivery-reps/pages/VanSalesMobilePage.tsx",
      "utf8",
    );
    expect(page.indexOf("<TargetMetricsCard")).toBeGreaterThan(
      page.indexOf("<SettleTab"),
    );
    expect(page.match(/<TargetMetricsCard/g)).toHaveLength(1);
  });
});

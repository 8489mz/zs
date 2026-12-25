import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RoutesKpiDebtByRep } from "./routes-kpi-debt-by-rep";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: "ar" },
  }),
}));

const customers: any[] = [
  {
    customerId: 1,
    customerName: "محل البركة",
    customerCode: "C-0001",
    balance: 2500,
    unassignedBalance: 0,
    repBalances: [
      {
        repId: 11,
        repName: "محمود",
        balance: 500,
        totalDebit: 500,
        totalCredit: 0,
        lastSaleAt: "2026-12-24T07:00:00.000Z",
        lastCollectionAt: null,
      },
      {
        repId: 22,
        repName: "بيتر",
        balance: 2000,
        totalDebit: 2000,
        totalCredit: 0,
        lastSaleAt: null,
        lastCollectionAt: "2026-12-23T07:00:00.000Z",
      },
    ],
  },
];

describe("supervisor debt by rep, both ways", () => {
  it("customers list expands to reps with amounts", () => {
    render(<RoutesKpiDebtByRep customerRoutes={customers} isLoading={false} />);
    expect(screen.getByText(/محل البركة/)).toBeTruthy();
    expect(screen.queryByText(/بيتر/)).toBeNull();
    fireEvent.click(screen.getByText(/محل البركة/));
    expect(screen.getByText(/محمود/)).toBeTruthy();
    expect(screen.getByText(/بيتر/)).toBeTruthy();
    expect(screen.getByText(/2,000\.00/)).toBeTruthy();
    expect(screen.getAllByText(/آخر بيع/).length).toBeGreaterThan(0);
  });

  it("reps list expands to customer grid cards with amounts", () => {
    render(<RoutesKpiDebtByRep customerRoutes={customers} isLoading={false} />);
    fireEvent.click(screen.getByText("حسب المندوب"));
    expect(screen.getByText(/بيتر/)).toBeTruthy();
    fireEvent.click(screen.getByText(/بيتر/));
    expect(screen.getByText(/محل البركة/)).toBeTruthy();
    expect(screen.getAllByText(/2,000\.00/).length).toBeGreaterThan(0);
    expect(screen.getByText(/آخر تحصيل/)).toBeTruthy();
  });
});

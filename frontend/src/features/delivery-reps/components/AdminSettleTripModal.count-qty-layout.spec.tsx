/*
 * Owner screenshot 2026-12-23: in the admin van-settlement dialog the
 * stock-count qty box stretched huge and the product name beside it
 * was squeezed and clipped — the opposite of what it should be. The
 * compact-dialog CSS forces width:100% !important on every input, so
 * the qty input carries the van-settle-count-qty class that the dialog
 * stylesheet exempts to a number-sized box, and the name wraps instead
 * of ellipsizing. Drives the real modal with a mocked api.
 */
import { render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { AdminSettleTripModal } from "./AdminSettleTripModal";
import { createTestQueryClient } from "@/test/test-query-client";

const { mockGetTripDetails } = vi.hoisted(() => ({
  mockGetTripDetails: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: "ar" },
  }),
}));

vi.mock("../api/van-sales.api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/van-sales.api")>();
  return {
    ...actual,
    vanSalesApi: {
      ...actual.vanSalesApi,
      getTripDetails: mockGetTripDetails,
      settleTripAdmin: vi.fn(),
    },
  };
});

vi.mock("@/shared/components/system-alert", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  systemConfirm: vi.fn(async () => true),
}));

describe("AdminSettleTripModal stock-count qty layout", () => {
  it("qty input is number-sized via the exempt class and the product name wraps unclipped", async () => {
    mockGetTripDetails.mockResolvedValue({
      trip: {
        id: 17,
        repId: 4,
        repName: "حسين",
        vehiclePlate: "س 1234",
        sourceWarehouseName: "المخزن الرئيسي",
        salesAmount: 150,
        cashCollected: 250,
        startOdometer: 100,
        endOdometer: 0,
        submittedPerDayCash: null,
      },
      totalExpenses: 0,
      expectedCash: 250,
      dayBuckets: [],
      vanStock: [
        {
          productId: 9,
          productName: "اوريو مغطس 20 جنيه 9 قطع",
          qty: 4,
          ceilingQty: 5,
        },
      ],
      sales: [],
      collections: [],
      returns: [],
    });

    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <AdminSettleTripModal tripId={17} onClose={vi.fn()} />
      </QueryClientProvider>,
    );

    const name = await screen.findByText("اوريو مغطس 20 جنيه 9 قطع");
    expect((name as HTMLElement).style.textOverflow).not.toBe("ellipsis");
    expect((name as HTMLElement).style.whiteSpace).not.toBe("nowrap");

    const qty = screen.getByPlaceholderText("4") as HTMLInputElement;
    expect(qty.classList.contains("van-settle-count-qty")).toBe(true);
    expect(qty.style.width).toBe("64px");
  });
});

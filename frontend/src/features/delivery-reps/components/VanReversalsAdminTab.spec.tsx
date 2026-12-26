/*
 * INV-VAN-PAYMENT-REVERSAL-AUDIT: the reversals tab lists cancelled
 * invoices / approved returns / reversed collections with rep,
 * customer, actor and reason, and a recent collection reverses
 * only with a mandatory reason + supervisor password.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { VanReversalsAdminTab } from "./VanReversalsAdminTab";
import { createTestQueryClient } from "@/test/test-query-client";

const { mockGetReversals, mockReverse } = vi.hoisted(() => ({
  mockGetReversals: vi.fn(),
  mockReverse: vi.fn(),
}));

vi.mock("../api/van-sales.api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/van-sales.api")>();
  return {
    ...actual,
    vanSalesApi: {
      ...actual.vanSalesApi,
      getReversals: mockGetReversals,
      reverseFieldCollection: mockReverse,
    },
  };
});

describe("VanReversalsAdminTab", () => {
  it("lists reversals with actor/reason and reverses a collection with reason + password", async () => {
    mockGetReversals.mockResolvedValue({
      items: [
        {
          kind: "payment_reversal",
          id: 9,
          docNo: "COL-261226-0002",
          amount: 500,
          at: "2026-12-26T16:00:00.000Z",
          reason: "اتسجلت مرتين بالغلط",
          repName: "بيتر مجدي",
          customerName: "ماركت النور",
          actorName: "المشرف",
        },
      ],
      collections: [
        {
          id: 42,
          amount: 500,
          channel: "cash",
          receiptNo: "COL-261226-0003",
          createdAt: "2026-12-26T15:00:00.000Z",
          tripId: 55,
          customerName: "ماركت النور",
          repName: "بيتر مجدي",
        },
      ],
    });
    mockReverse.mockResolvedValue({
      ok: true,
      receiptNo: "COL-261226-0003",
      amount: 500,
      newBalance: 500,
    });

    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <VanReversalsAdminTab />
      </QueryClientProvider>,
    );

    // INV-REVERSALS-FILTERS-COMPACT: filters in one compact grid row
    // (wrapping to two rows on narrower desktop), never one per row.
    const filters = screen.getByTestId("reversals-filters");
    expect(filters.style.display).toBe("grid");
    expect(filters.style.gridTemplateColumns).toContain("auto-fit");
    expect(filters.children).toHaveLength(6);

    expect(await screen.findByText("دفعة معكوسة")).toBeTruthy();
    expect(screen.getByText("اتسجلت مرتين بالغلط")).toBeTruthy();
    expect(screen.getAllByText("المشرف").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByText("عكس الدفعة"));
    const confirm = await screen.findByText("تأكيد عكس الدفعة");
    expect((confirm as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("سبب العكس"), {
      target: { value: "اتسجلت مرتين" },
    });
    fireEvent.change(screen.getByLabelText("كلمة مرور المشرف"), {
      target: { value: "supervisor-pass-1" },
    });
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(mockReverse).toHaveBeenCalledWith(42, {
        supervisorPassword: "supervisor-pass-1",
        reason: "اتسجلت مرتين",
      }),
    );
  });
});

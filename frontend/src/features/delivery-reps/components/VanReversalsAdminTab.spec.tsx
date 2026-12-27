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

const {
  mockGetReversals,
  mockReverse,
  mockGrantLateDiscount,
  mockListReps,
  mockCustomerRoutes,
} = vi.hoisted(() => ({
  mockGetReversals: vi.fn(),
  mockReverse: vi.fn(),
  mockGrantLateDiscount: vi.fn(),
  mockListReps: vi.fn(),
  mockCustomerRoutes: vi.fn(),
}));

vi.mock("../api/van-sales.api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/van-sales.api")>();
  return {
    ...actual,
    vanSalesApi: {
      ...actual.vanSalesApi,
      getReversals: mockGetReversals,
      reverseFieldCollection: mockReverse,
      grantLateDiscount: mockGrantLateDiscount,
      getSupervisorCustomerRoutes: mockCustomerRoutes,
    },
  };
});

vi.mock("@/shared/api/delivery-reps.api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/shared/api/delivery-reps.api")>();
  return {
    ...actual,
    deliveryRepsApi: { ...actual.deliveryRepsApi, list: mockListReps },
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
      invoices: [
        {
          id: 77,
          docNo: "VAN-261226-0001",
          total: 1000,
          granted: 0,
          remaining: 1000,
          paymentType: "cash",
          createdAt: "2026-12-26T14:00:00.000Z",
          tripId: 55,
          customerName: "ماركت النور",
          repName: "بيتر مجدي",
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
    mockGrantLateDiscount.mockResolvedValue({
      ok: true,
      id: 5,
      docNo: "VAN-261226-0001",
      amount: 50,
      cashAmount: 50,
      creditAmount: 0,
      remaining: 950,
    });
    mockListReps.mockResolvedValue([
      {
        id: 1,
        name: "بيتر مجدي",
        vehicle_plate: "9471",
        is_active: true,
        is_van_rep: true,
      },
      {
        id: 2,
        name: "محمود",
        vehicle_plate: "1961",
        is_active: true,
        is_van_rep: true,
      },
    ]);
    mockCustomerRoutes.mockResolvedValue([
      { customerId: 10, customerName: "ماركت النور", customerCode: "C-10" },
      { customerId: 11, customerName: "ماركت السلام", customerCode: "C-11" },
    ]);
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

    // INV-REVERSALS-PAGE-SECTIONS: three clearly separated cards —
    // audit log (filters inside it), late discount, collection
    // reversal — never tables bleeding into each other.
    const audit = screen.getByTestId("reversals-section-audit");
    const discount = screen.getByTestId("reversals-section-discount");
    const collections = screen.getByTestId("reversals-section-collections");
    expect(audit.contains(filters)).toBe(true);
    expect(audit.textContent).toContain("سجل العمليات العكسية");
    expect(discount.textContent).toContain("خصم لاحق على فاتورة");
    expect(collections.textContent).toContain("عكس دفعة تحصيل");
    expect(screen.getByText("مسح الفلاتر")).toBeTruthy();

    // INV-REVERSALS-REP-DROPDOWN-CUSTOMER-AUTOCOMPLETE: rep is a
    // dropdown of registered reps (never free text); customer typing
    // suggests matching customers to pick from.
    const repSelect = screen.getByLabelText("المندوب") as HTMLSelectElement;
    expect(repSelect.tagName).toBe("SELECT");
    expect(
      await screen.findByRole("option", { name: /بيتر مجدي/ }),
    ).toBeTruthy();
    fireEvent.change(repSelect, { target: { value: "بيتر مجدي" } });
    await waitFor(() =>
      expect(mockGetReversals).toHaveBeenCalledWith(
        expect.objectContaining({ rep: "بيتر مجدي" }),
      ),
    );
    const customerInput = screen.getByLabelText("العميل") as HTMLInputElement;
    fireEvent.change(customerInput, { target: { value: "ماركت" } });
    await waitFor(() =>
      expect(mockCustomerRoutes).toHaveBeenCalledWith({ search: "ماركت" }),
    );
    const datalist = document.getElementById(
      customerInput.getAttribute("list") || "",
    );
    await waitFor(() =>
      expect(
        Array.from(datalist?.querySelectorAll("option") || []).map(
          (o) => o.value,
        ),
      ).toContain("ماركت النور"),
    );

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

    // INV-VAN-LATE-DISCOUNT-ADJUSTMENT: an open-trip invoice grants
    // the missed discount with amount + mandatory reason + password.
    fireEvent.click(await screen.findByText("خصم لاحق"));
    const grantConfirm = await screen.findByText("تأكيد الخصم اللاحق");
    expect((grantConfirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("قيمة الخصم اللاحق"), {
      target: { value: "50" },
    });
    fireEvent.change(screen.getByLabelText("سبب الخصم اللاحق"), {
      target: { value: "خصم متفق عليه والمندوب معرفش يعمله" },
    });
    fireEvent.change(screen.getByLabelText("كلمة مرور المشرف للخصم"), {
      target: { value: "supervisor-pass-1" },
    });
    expect((grantConfirm as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(grantConfirm);
    await waitFor(() =>
      expect(mockGrantLateDiscount).toHaveBeenCalledWith(
        77,
        expect.objectContaining({
          amount: 50,
          supervisorPassword: "supervisor-pass-1",
          reason: "خصم متفق عليه والمندوب معرفش يعمله",
        }),
      ),
    );
  });
});

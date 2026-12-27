/*
 * INV-POS-OVERPAYMENT-ACCOUNT-ALLOCATION: the explicit excess choice.
 * Cash change is the default, account retention needs a selected
 * customer, and electronic excess disables cash change without auto-selecting account.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PosExcessDispositionSection } from "./PosExcessDispositionSection";

function makePos(overrides: Record<string, unknown> = {}) {
  return {
    totals: { total: 2000 },
    storeCreditUsed: 0,
    collectibleTotal: 2000,
    cashAmount: 3000,
    cardAmount: 0,
    transferAmount: 0,
    tenderedAmount: 3000,
    paidAmount: 3000,
    customerId: "77",
    orderType: "takeaway",
    excessDisposition: "change",
    setExcessDisposition: vi.fn(),
    selectedCustomerBalance: 500,
    ...overrides,
  } as never;
}

describe("PosExcessDispositionSection", () => {
  it("shows both choices with cash change default and prior balance", () => {
    const pos = makePos();
    render(<PosExcessDispositionSection pos={pos} />);
    expect(screen.getByTestId("pos-excess-change")).toBeTruthy();
    expect(screen.getByTestId("pos-excess-account")).toBeTruthy();
    expect(screen.getByText(/الحساب السابق عليه/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("pos-excess-account"));
    expect(
      (pos as { setExcessDisposition: ReturnType<typeof vi.fn> })
        .setExcessDisposition,
    ).toHaveBeenCalledWith("account");
  });

  it("disables account retention without a customer", () => {
    render(<PosExcessDispositionSection pos={makePos({ customerId: "" })} />);
    expect(
      (screen.getByTestId("pos-excess-account") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText(/يتطلب اختيار عميل/)).toBeTruthy();
  });

  it("electronic excess disables cash change but never auto-selects account", () => {
    const pos = makePos({ cashAmount: 0, cardAmount: 3000, tenderedAmount: 0 });
    render(<PosExcessDispositionSection pos={pos} />);
    expect(
      (screen.getByTestId("pos-excess-change") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (pos as { setExcessDisposition: ReturnType<typeof vi.fn> })
        .setExcessDisposition,
    ).not.toHaveBeenCalled();
    expect(screen.getByText(/اختر «ترحيل الزيادة لحساب العميل» صراحةً/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("pos-excess-account"));
    expect(
      (pos as { setExcessDisposition: ReturnType<typeof vi.fn> })
        .setExcessDisposition,
    ).toHaveBeenCalledWith("account");
  });

  it("shows the store-credit auto-offset even without excess", () => {
    render(
      <PosExcessDispositionSection
        pos={makePos({
          totals: { total: 3000 },
          storeCreditUsed: 2000,
          collectibleTotal: 1000,
          cashAmount: 1000,
          tenderedAmount: 1000,
          paidAmount: 1000,
        })}
      />,
    );
    expect(screen.getByText(/من رصيد سابق له/)).toBeTruthy();
    expect(screen.queryByTestId("pos-excess-account")).toBeNull();
  });

  it("renders nothing for delivery or exact payment", () => {
    const { container } = render(
      <PosExcessDispositionSection pos={makePos({ orderType: "delivery" })} />,
    );
    expect(container.firstChild).toBeNull();
  });
});

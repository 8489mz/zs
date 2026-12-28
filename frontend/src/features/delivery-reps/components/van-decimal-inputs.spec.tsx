import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CompactStepper } from "./load-requisition/LoadRequisitionTypes";
import { VanCheckoutPaymentBody } from "./van-sale-checkout/VanCheckoutPaymentBody";

function typeCharByChar(input: HTMLInputElement, text: string) {
  for (const ch of text) {
    fireEvent.change(input, { target: { value: input.value + ch } });
  }
}

function CheckoutHarness() {
  const [cashInput, setCashInput] = useState("");
  const [cashDiscountAmount, setCashDiscountAmount] = useState(0);
  const t = ((_k: string, d?: string) => d ?? _k) as never;
  return (
    <>
      <VanCheckoutPaymentBody
        paymentMethod="cash"
        t={t}
        cashInput={cashInput}
        setCashInput={setCashInput}
        netCashDue={1000}
        isActuallySplit={false}
        splitCreditDebt={0}
        changeDue={0}
        canGiveDiscount
        canGiveInvoiceDiscount
        discountCapPercent={5}
        showCashDiscount
        cashDiscountAmount={cashDiscountAmount}
        setShowCashDiscount={() => {}}
        cartTotal={1000}
        setCashDiscountAmount={setCashDiscountAmount}
        hasCustomer={false}
        customerBalanceAfter={0}
      />
      <output data-testid="discount">{cashDiscountAmount}</output>
      <output data-testid="cash">{cashInput}</output>
    </>
  );
}

function StepperHarness() {
  const [value, setValue] = useState(0);
  return (
    <>
      <CompactStepper
        value={value}
        unitLabel="كيلو"
        isDecimal
        step={0.1}
        onIncrement={() => setValue((v) => v + 0.1)}
        onDecrement={() => setValue((v) => Math.max(0, v - 0.1))}
        onChange={setValue}
      />
      <output data-testid="qty">{value}</output>
    </>
  );
}

// INV-VAN-DECIMAL-INPUT-DRAFT on the real rep screens: typing a decimal
// discount/weight char by char must not multiply it by ten.
describe("van decimal inputs (INV-VAN-DECIMAL-INPUT-DRAFT)", () => {
  it("cash discount 2.5 stays 2.5, not 25", () => {
    render(<CheckoutHarness />);
    const input = screen.getByLabelText("خصم نقدي") as HTMLInputElement;
    fireEvent.focus(input);
    typeCharByChar(input, "2.5");
    expect(input.value).toBe("2.5");
    expect(screen.getByTestId("discount").textContent).toBe("2.5");
  });

  it("cash discount 12.75 stays 12.75, not the whole invoice", () => {
    render(<CheckoutHarness />);
    const input = screen.getByLabelText("خصم نقدي") as HTMLInputElement;
    fireEvent.focus(input);
    typeCharByChar(input, "12.75");
    expect(screen.getByTestId("discount").textContent).toBe("12.75");
  });

  it("paid cash retains 1,250 visible invalid instead of reading it as 1", () => {
    render(<CheckoutHarness />);
    const input = screen.getByLabelText("المستلم كاش") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "1,250" } });
    expect(input.value).toBe("1,250");
    expect(screen.getByTestId("cash").textContent).toBe("1,250");
    expect(screen.getByRole("alert").textContent).toContain("من غير فاصلة");
  });

  it("cash discount .5 equals 0.5", () => {
    render(<CheckoutHarness />);
    const input = screen.getByLabelText("خصم نقدي") as HTMLInputElement;
    fireEvent.focus(input);
    typeCharByChar(input, ".5");
    expect(screen.getByTestId("discount").textContent).toBe("0.5");
  });

  it("cash discount 1,250 retained visible invalid, not guessed", () => {
    render(<CheckoutHarness />);
    const input = screen.getByLabelText("خصم نقدي") as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "1,250" } });
    expect(input.value).toBe("1,250");
    expect(screen.getByRole("alert").textContent).toContain("من غير فاصلة");
  });

  it("load weight 2.5 stays 2.5, not 25", () => {
    render(<StepperHarness />);
    const input = screen.getByLabelText("كيلو") as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "" } });
    typeCharByChar(input, "2.5");
    expect(input.value).toBe("2.5");
    expect(screen.getByTestId("qty").textContent).toBe("2.5");
  });
});

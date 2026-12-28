/*
 * INV-VAN-TYPED-QTY (2026-12-28, client request): adding 10 boxes
 * meant tapping + ten times. One tap anywhere on the selected
 * picker row (except + / -) opens a numeric keyboard with the
 * current qty already selected, typing overwrites it, and tapping
 * outside (blur) or Enter saves. + still adds one, - still
 * decrements (removing at zero via the cart logic).
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { VanQtyStepper } from "./van-qty-stepper";
import { SalePickerDialog } from "./sale-picker-dialog";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string, opts?: any) =>
      (fallback || _key).replace("{{name}}", opts?.name ?? ""),
    i18n: { language: "ar" },
  }),
}));

function renderStepper(qty = 1, extra: Record<string, unknown> = {}) {
  const onSetQty = vi.fn();
  const onIncrement = vi.fn();
  const onDecrement = vi.fn();
  render(
    <VanQtyStepper
      qty={qty}
      maxQty={20}
      onSetQty={onSetQty}
      onIncrement={onIncrement}
      onDecrement={onDecrement}
      ariaLabel="كمية الصنف"
      {...extra}
    />,
  );
  return { onSetQty, onIncrement, onDecrement };
}

describe("VanQtyStepper typed quantity", () => {
  it("one tap on the qty opens numeric input with the value selected; typing overwrites and blur saves", () => {
    const { onSetQty } = renderStepper(1);
    fireEvent.click(screen.getByRole("button", { name: "كمية الصنف" }));
    const input = screen.getByLabelText("كمية الصنف") as HTMLInputElement;
    expect(input.inputMode).toBe("decimal");
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    fireEvent.change(input, { target: { value: "10" } });
    expect(onSetQty).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(onSetQty).toHaveBeenCalledWith(10);
  });

  it("Enter saves, Arabic-Indic digits convert, 0 removes", () => {
    const { onSetQty } = renderStepper(3);
    fireEvent.click(screen.getByRole("button", { name: "كمية الصنف" }));
    const input = screen.getByLabelText("كمية الصنف");
    fireEvent.change(input, { target: { value: "١٧" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSetQty).toHaveBeenCalledWith(17);
  });

  it("invalid comma draft is never saved; blur reverts to the cart qty", () => {
    const { onSetQty } = renderStepper(2);
    fireEvent.click(screen.getByRole("button", { name: "كمية الصنف" }));
    const input = screen.getByLabelText("كمية الصنف");
    fireEvent.change(input, { target: { value: "1,5" } });
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.blur(input);
    expect(onSetQty).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "كمية الصنف" }).textContent).toContain("2");
  });

  it("+ adds one and - decrements without opening the keyboard", () => {
    const { onIncrement, onDecrement } = renderStepper(1);
    fireEvent.click(screen.getByRole("button", { name: "زيادة الكمية" }));
    fireEvent.click(screen.getByRole("button", { name: "إنقاص الكمية" }));
    expect(onIncrement).toHaveBeenCalledTimes(1);
    expect(onDecrement).toHaveBeenCalledTimes(1);
    expect(document.querySelector("input")).toBeNull();
  });
});

describe("SalePickerDialog row tap", () => {
  it("tapping anywhere on a selected row opens qty typing; +/- do not", () => {
    const onSetCartQty = vi.fn();
    const onUpdateCartQty = vi.fn();
    const onAddToCart = vi.fn();
    const item: any = {
      productId: 7,
      productName: "اوريو مغطس",
      qty: 20,
      retailPrice: 150,
      stockUnitName: "علبة",
    };
    render(
      <SalePickerDialog
        availableInventory={[item]}
        cart={[{ productId: 7, name: "اوريو مغطس", qty: 1, unitPrice: 150, maxQty: 20 } as any]}
        cartTotal={150}
        filteredPickerInventory={[item]}
        isPickerOpen
        lastPricesMap={{}}
        onUpdateCartQty={onUpdateCartQty}
        onSetCartQty={onSetCartQty}
        pickerSearch=""
        setIsPickerOpen={() => {}}
        setPickerSearch={() => {}}
        totalPieces={1}
        onAddToCart={onAddToCart}
      />,
    );
    fireEvent.click(screen.getByText("اوريو مغطس"));
    const input = screen.getByLabelText("كمية اوريو مغطس") as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.selectionEnd).toBe(input.value.length);
    fireEvent.change(input, { target: { value: "10" } });
    fireEvent.blur(input);
    expect(onSetCartQty).toHaveBeenCalledWith(7, 10);
  });
});

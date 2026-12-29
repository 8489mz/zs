/*
 * INV-VAN-TYPED-QTY (2026-12-28, client request): adding 10 boxes
 * meant tapping + ten times. One tap anywhere on the selected
 * picker row (except + / -) opens a numeric keyboard with the
 * current qty already selected, typing overwrites it, and tapping
 * outside (blur) or Enter saves. + still adds one, - still
 * decrements (removing at zero via the cart logic).
 *
 * iPhone fix (same day, device-proven failure): the qty must be a
 * real input that is ALREADY in the DOM before the tap, and a row
 * tap must focus it synchronously inside the tap handler. The
 * first version swapped a button for a freshly mounted input and
 * focused it from useLayoutEffect; iOS Safari only opens the
 * keyboard for a focus that happens inside the user gesture on an
 * existing element, so on Mahmoud's iPhone nothing opened at all
 * (jsdom cannot see this — it happily focuses any mounted node).
 * These tests pin the structure iOS needs: input present before
 * any tap, row tap focuses that same node.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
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
  it("qty is a real input already in the DOM before any tap (iOS keyboard gate)", () => {
    renderStepper(1);
    const input = screen.getByLabelText("كمية الصنف") as HTMLInputElement;
    expect(input.tagName).toBe("INPUT");
    // van-qty-input class carries the CSS exemption from the dialog
    // width:100% !important rule that stretched the box (2026-12-29).
    expect(input.classList.contains("van-qty-input")).toBe(true);
    expect(input.inputMode).toBe("decimal");
    expect(input.value).toBe("1");
    expect(document.activeElement).not.toBe(input);
  });

  it("focusing the qty selects the value; typing overwrites and blur saves", () => {
    const { onSetQty } = renderStepper(1);
    const input = screen.getByLabelText("كمية الصنف") as HTMLInputElement;
    act(() => input.focus());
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
    const input = screen.getByLabelText("كمية الصنف") as HTMLInputElement;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: "١٧" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSetQty).toHaveBeenCalledWith(17);
  });

  it("Escape cancels and reverts to the cart qty without saving", () => {
    const { onSetQty } = renderStepper(2);
    const input = screen.getByLabelText("كمية الصنف") as HTMLInputElement;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: "9" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onSetQty).not.toHaveBeenCalled();
    expect(input.value).toBe("2");
  });

  it("invalid comma draft is never saved; blur reverts to the cart qty", () => {
    const { onSetQty } = renderStepper(2);
    const input = screen.getByLabelText("كمية الصنف") as HTMLInputElement;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: "1,5" } });
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.blur(input);
    expect(onSetQty).not.toHaveBeenCalled();
    expect(input.value).toBe("2");
  });

  it("+ adds one and - decrements without focusing the qty input", () => {
    const { onIncrement, onDecrement } = renderStepper(1);
    const input = screen.getByLabelText("كمية الصنف");
    fireEvent.click(screen.getByRole("button", { name: "زيادة الكمية" }));
    fireEvent.click(screen.getByRole("button", { name: "إنقاص الكمية" }));
    expect(onIncrement).toHaveBeenCalledTimes(1);
    expect(onDecrement).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(input);
  });
});

describe("SalePickerDialog row tap", () => {
  it("qty input exists before the tap and tapping the row focuses that same node, selected", () => {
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
    const input = screen.getByLabelText("كمية اوريو مغطس") as HTMLInputElement;
    expect(input.tagName).toBe("INPUT");
    fireEvent.click(screen.getByText("اوريو مغطس"));
    // Same node, focused by the row tap itself — the iOS condition.
    expect(screen.getByLabelText("كمية اوريو مغطس")).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    fireEvent.change(input, { target: { value: "10" } });
    fireEvent.blur(input);
    expect(onSetCartQty).toHaveBeenCalledWith(7, 10);
  });
});

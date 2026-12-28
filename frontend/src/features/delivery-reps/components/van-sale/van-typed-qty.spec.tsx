/*
 * INV-VAN-PICKER-TYPED-QTY: after إضافة (qty 1) the rep taps anywhere
 * on the selected row except +/- and types the quantity directly:
 * numeric keyboard (type=text, inputMode=decimal), current qty
 * auto-selected so typing overwrites, blur/Enter saves through
 * onUpdateCartQty as a DELTA only. +/- step 1 (minus at 1 removes via
 * the existing delta handler), empty/invalid blur reverts, explicit 0
 * removes, and a typed value clamps to the converted cap
 * maxQtyInSaleUnit(vanPieces, unitMultiplier) — never the raw piece
 * count (the old isMax compared sale-unit qty against pieces, so
 * 3 cartons on a 46-piece van never showed as max).
 * Same cart, three surfaces: sale-picker-dialog (primary),
 * VanInventoryTab, van-sale/sale-products.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SalePickerDialog } from "./sale-picker-dialog";
import { SaleProducts } from "./sale-products";
import { VanInventoryTab } from "../VanInventoryTab";
import type { CartItem } from "./van-sale-types";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: "ar" },
  }),
}));

const stockItem = (qty: number) =>
  ({
    productId: 1,
    productName: "صنف كتابة الكمية",
    barcode: "6220000990011",
    qty,
    mainWarehouseQty: 50,
    costPrice: 8,
    retailPrice: 12,
    unitName: "كرتونة",
    packagingUnit: { name: "كرتونة", multiplier: 12 },
    stockUnitName: "قطعة",
    availableUnits: [
      { id: 1, name: "قطعة", multiplier: 1, isBase: true },
      { id: 2, name: "كرتونة", multiplier: 12, isBase: false },
    ],
  }) as any;

const cartLine = (qty: number, unitMultiplier = 1, maxQty = 100): CartItem => ({
  productId: 1,
  name: "صنف كتابة الكمية",
  qty,
  unitPrice: 12,
  maxQty,
  unitName: unitMultiplier > 1 ? "كرتونة" : "قطعة",
  unitMultiplier,
});

function renderPicker(cart: CartItem[], pieces: number) {
  const onUpdateCartQty = vi.fn();
  const onAddToCart = vi.fn();
  const item = stockItem(pieces);
  render(
    <SalePickerDialog
      availableInventory={[item]}
      cart={cart}
      cartTotal={0}
      filteredPickerInventory={[item]}
      isPickerOpen
      lastPricesMap={{}}
      onUpdateCartQty={onUpdateCartQty}
      pickerSearch=""
      setIsPickerOpen={() => {}}
      setPickerSearch={() => {}}
      totalPieces={cart[0]?.qty ?? 0}
      onAddToCart={onAddToCart}
    />,
  );
  return { onUpdateCartQty, onAddToCart };
}

const qtyInput = () => screen.getByLabelText("الكمية") as HTMLInputElement;

describe("INV-VAN-PICKER-TYPED-QTY sale-picker-dialog", () => {
  it("row tap opens a focused numeric input with the qty auto-selected", () => {
    renderPicker([cartLine(12)], 100);
    fireEvent.click(screen.getByText("صنف كتابة الكمية"));
    const input = qtyInput();
    expect(input.type).toBe("text");
    expect(input.inputMode).toBe("decimal");
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("12");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(2);
  });

  it("overwrite + blur commits only the delta", () => {
    const { onUpdateCartQty } = renderPicker([cartLine(12)], 100);
    fireEvent.click(screen.getByText("صنف كتابة الكمية"));
    fireEvent.change(qtyInput(), { target: { value: "5" } });
    fireEvent.blur(qtyInput());
    expect(onUpdateCartQty).toHaveBeenCalledTimes(1);
    expect(onUpdateCartQty).toHaveBeenCalledWith(1, -7);
    expect(screen.queryByLabelText("الكمية")).toBeNull();
  });

  it("Enter saves the typed qty as a delta", () => {
    const { onUpdateCartQty } = renderPicker([cartLine(2)], 100);
    fireEvent.click(screen.getByText("صنف كتابة الكمية"));
    fireEvent.change(qtyInput(), { target: { value: "9" } });
    fireEvent.keyDown(qtyInput(), { key: "Enter" });
    expect(onUpdateCartQty).toHaveBeenCalledWith(1, 7);
  });

  it("typed qty over the converted carton cap clamps to floor(pieces/multiplier)", () => {
    // 46 pieces, selling cartons of 12 -> cap 3 cartons, not 46.
    const { onUpdateCartQty } = renderPicker([cartLine(2, 12, 46)], 46);
    fireEvent.click(screen.getByText("صنف كتابة الكمية"));
    fireEvent.change(qtyInput(), { target: { value: "99" } });
    fireEvent.blur(qtyInput());
    expect(onUpdateCartQty).toHaveBeenCalledWith(1, 1);
  });

  it("isMax uses the converted cap: 3 cartons on 46 pieces disables +", () => {
    renderPicker([cartLine(3, 12, 46)], 46);
    expect(
      (screen.getByTitle("تم بلوغ أقصى كمية بالسيارة") as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("explicit 0 removes the line (delta = -qty)", () => {
    const { onUpdateCartQty } = renderPicker([cartLine(2)], 100);
    fireEvent.click(screen.getByText("صنف كتابة الكمية"));
    fireEvent.change(qtyInput(), { target: { value: "0" } });
    fireEvent.blur(qtyInput());
    expect(onUpdateCartQty).toHaveBeenCalledWith(1, -2);
  });

  it("empty blur reverts without committing", () => {
    const { onUpdateCartQty } = renderPicker([cartLine(4)], 100);
    fireEvent.click(screen.getByText("صنف كتابة الكمية"));
    fireEvent.change(qtyInput(), { target: { value: "" } });
    fireEvent.blur(qtyInput());
    expect(onUpdateCartQty).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("الكمية")).toBeNull();
  });

  it("invalid blur reverts without committing", () => {
    const { onUpdateCartQty } = renderPicker([cartLine(4)], 100);
    fireEvent.click(screen.getByText("صنف كتابة الكمية"));
    fireEvent.change(qtyInput(), { target: { value: "abc" } });
    fireEvent.blur(qtyInput());
    expect(onUpdateCartQty).not.toHaveBeenCalled();
  });

  it("+/- step by 1 and never open the qty input", () => {
    const { onUpdateCartQty, onAddToCart } = renderPicker([cartLine(1)], 100);
    fireEvent.click(screen.getByTitle("زيادة صنف"));
    expect(onAddToCart).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText("الكمية")).toBeNull();
    // minus at qty 1 removes through the existing delta handler
    fireEvent.click(screen.getByTitle("إنقاص صنف"));
    expect(onUpdateCartQty).toHaveBeenCalledWith(1, -1);
    expect(screen.queryByLabelText("الكمية")).toBeNull();
  });
});

describe("INV-VAN-PICKER-TYPED-QTY twins (same cart)", () => {
  it("VanInventoryTab: row tap types, clamps to converted cap, delta only", () => {
    const onUpdateCartQty = vi.fn();
    render(
      <VanInventoryTab
        stockSearch=""
        onSearchChange={() => {}}
        filteredInventory={[stockItem(46)]}
        cart={[cartLine(2, 12, 46)]}
        onAddToCart={() => {}}
        onUpdateCartQty={onUpdateCartQty}
      />,
    );
    fireEvent.click(screen.getByText("صنف كتابة الكمية"));
    const input = qtyInput();
    expect(document.activeElement).toBe(input);
    expect(input.selectionEnd).toBe(1);
    fireEvent.change(input, { target: { value: "99" } });
    fireEvent.blur(input);
    expect(onUpdateCartQty).toHaveBeenCalledWith(1, 1);
  });

  it("sale-products: row tap types, 0 removes, +/- never open the input", () => {
    const onUpdateCartQty = vi.fn();
    render(
      <SaleProducts
        availableInventory={[]}
        cart={[cartLine(3, 12, 46)]}
        handleAutoInsertBonuses={() => {}}
        handleQuickSelectProduct={() => {}}
        inventorySelectOptions={[]}
        onGoToInventory={() => {}}
        onUpdateCartQty={onUpdateCartQty}
        promoEvaluation={null}
        setIsPickerOpen={() => {}}
        totalPieces={36}
      />,
    );
    fireEvent.click(screen.getByTitle("زيادة الكمية"));
    expect(onUpdateCartQty).toHaveBeenCalledWith(1, 1);
    expect(screen.queryByLabelText("الكمية")).toBeNull();
    onUpdateCartQty.mockClear();
    fireEvent.click(screen.getByText("صنف كتابة الكمية"));
    fireEvent.change(qtyInput(), { target: { value: "0" } });
    fireEvent.blur(qtyInput());
    expect(onUpdateCartQty).toHaveBeenCalledWith(1, -3);
  });
});

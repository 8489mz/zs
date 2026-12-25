/*
 * Bonus toggle visibility: bonus needs BOTH the per-item dashboard
 * toggle (bonusEnabled, default off) AND an active free-bonus
 * (BOGO) promotion entitling the qty, so the +بونص button renders
 * only on an enabled promotion bonus product (or a line already
 * marked bonus, so it can be unmarked) — never on every cart line.
 * Either gate missing -> no button. The per-line discount boxes
 * sit in one fixed-width slot so they align across rows.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SaleProducts } from "./sale-products";
import type { CartItem } from "./van-sale-types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback || _key,
    i18n: { language: "ar" },
  }),
}));

const cart: CartItem[] = [
  {
    productId: 1,
    name: "صنف عادي",
    qty: 2,
    unitPrice: 50,
    maxQty: 10,
    unitName: "علبة",
  },
  {
    productId: 2,
    name: "صنف البونص",
    qty: 1,
    unitPrice: 30,
    maxQty: 10,
    unitName: "علبة",
    bonusEnabled: true,
  },
];

function renderProducts(
  promoEvaluation: any,
  items: CartItem[] = cart,
  extra: Record<string, unknown> = {},
) {
  return render(
    <SaleProducts
      availableInventory={[]}
      cart={items}
      handleAutoInsertBonuses={() => {}}
      handleQuickSelectProduct={() => {}}
      inventorySelectOptions={[]}
      onGoToInventory={() => {}}
      onUpdateCartQty={() => {}}
      promoEvaluation={promoEvaluation}
      setIsPickerOpen={() => {}}
      totalPieces={3}
      onToggleBonus={() => {}}
      {...extra}
    />,
  );
}

const bogoFor = (productId: number) => ({
  appliedPromotions: [
    {
      description: "اشتري واحصل على بونص",
      applyType: "free_bonus",
      bonusItems: [{ productId, bonusQty: 1 }],
    },
  ],
  bonusItemsToAdd: [
    { productId, productName: "صنف", qty: 1, unitPrice: 0, isBonus: true },
  ],
  totalPromotionalDiscount: 0,
  upsellNudges: [],
});

describe("SaleProducts bonus button", () => {
  it("no promotion -> no bonus button on any line", () => {
    renderProducts(null);
    expect(screen.queryByText("+ بونص")).toBeNull();
    expect(screen.queryByText("✓ بونص")).toBeNull();
  });

  it("empty promotion evaluation -> no bonus button", () => {
    renderProducts({
      appliedPromotions: [],
      bonusItemsToAdd: [],
      totalPromotionalDiscount: 0,
      upsellNudges: [],
    });
    expect(screen.queryByText("+ بونص")).toBeNull();
  });

  it("active BOGO for product 2 -> button only on that line, not the other item", () => {
    renderProducts({
      appliedPromotions: [
        {
          description: "اشتري واحصل على بونص",
          applyType: "free_bonus",
          bonusItems: [{ productId: 2, bonusQty: 1 }],
        },
      ],
      bonusItemsToAdd: [
        {
          productId: 2,
          productName: "صنف البونص",
          qty: 1,
          unitPrice: 0,
          isBonus: true,
        },
      ],
      totalPromotionalDiscount: 0,
      upsellNudges: [],
    });
    const buttons = screen.getAllByText("+ بونص");
    expect(buttons).toHaveLength(1);
    // nowrap/fit: the label never wraps or shrinks in the toolbar.
    const style = (buttons[0] as HTMLElement).style;
    expect(style.whiteSpace).toBe("nowrap");
    expect(style.flexShrink).toBe("0");
  });

  it("bonusItemsToAdd alone (no appliedPromotions entry) still shows the button on an enabled item", () => {
    renderProducts({
      appliedPromotions: [],
      bonusItemsToAdd: [
        {
          productId: 2,
          productName: "صنف البونص",
          qty: 1,
          unitPrice: 0,
          isBonus: true,
        },
      ],
      totalPromotionalDiscount: 0,
      upsellNudges: [],
    });
    expect(screen.getAllByText("+ بونص")).toHaveLength(1);
  });

  it("active BOGO on a non-enabled item -> no bonus button (dashboard toggle off)", () => {
    renderProducts(bogoFor(1));
    expect(screen.queryByText("+ بونص")).toBeNull();
  });

  it("bonus-enabled item without a promotion -> no bonus button (entitlement still binds)", () => {
    renderProducts(null);
    expect(screen.queryByText("+ بونص")).toBeNull();
  });

  it("discount boxes align in one fixed-width slot across rows, bonus row keeps the slot", () => {
    renderProducts(
      null,
      [
        { ...cart[0], availableUnits: [
          { id: 1, name: "علبة", multiplier: 1, isBase: true },
          { id: 2, name: "كرتونة كبيرة جداً", multiplier: 12, isBase: false },
        ] },
        { ...cart[1], isBonus: true, unitPrice: 0 },
        { productId: 3, name: "صنف ثالث", qty: 1, unitPrice: 10, maxQty: 5, unitName: "قطعة" },
      ],
      { canGiveDiscount: true, discountCapPercent: 5, onLineDiscountChange: () => {} },
    );
    const slots = screen.getAllByTestId("van-line-discount-slot");
    expect(slots).toHaveLength(3);
    for (const slot of slots) {
      expect((slot as HTMLElement).style.width).toBe("104px");
      expect((slot as HTMLElement).style.flexShrink).toBe("0");
    }
    // Two editable discount inputs (the bonus row slot stays empty).
    expect(slots[0].querySelector("input")).toBeTruthy();
    expect(slots[1].querySelector("input")).toBeNull();
    expect(slots[2].querySelector("input")).toBeTruthy();
  });

  it("a line already marked bonus keeps its toggle so it can be unmarked", () => {
    renderProducts(null, [{ ...cart[0], isBonus: true, unitPrice: 0 }]);
    expect(screen.getByText("✓ بونص")).toBeTruthy();
  });
});

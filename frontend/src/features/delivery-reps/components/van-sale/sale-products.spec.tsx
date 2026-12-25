/*
 * Bonus toggle visibility: bonus is entitled only by an active
 * free-bonus (BOGO) promotion, so the +بونص button renders only on
 * the promotion's bonus product (or a line already marked bonus) —
 * never on every cart line. No promotion -> no button anywhere.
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
  },
];

function renderProducts(promoEvaluation: any, items: CartItem[] = cart) {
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
    />,
  );
}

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

  it("bonusItemsToAdd alone (no appliedPromotions entry) still shows the button", () => {
    renderProducts({
      appliedPromotions: [],
      bonusItemsToAdd: [
        {
          productId: 1,
          productName: "صنف عادي",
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

  it("a line already marked bonus keeps its toggle so it can be unmarked", () => {
    renderProducts(null, [{ ...cart[0], isBonus: true, unitPrice: 0 }]);
    expect(screen.getByText("✓ بونص")).toBeTruthy();
  });
});

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SalesTable } from "./SalesTable";
import type { Sale } from "@/types/domain";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string) =>
      ({
        "sales.cc0478": "تفاصيل",
        "sales.88c5d1": "طباعة",
        "sales.759fdc": "تعديل",
        "sales.b9568e": "إلغاء",
        "sales.901efe": "إجراءات",
      })[k] ?? k,
    i18n: { language: "ar" },
  }),
}));

vi.mock("@/features/sales/utils/sales-mappers", () => ({
  getSalesTableColumns: () => [
    { key: "docNo", header: "الفاتورة", cell: (s: Sale) => s.docNo },
  ],
}));

const base = {
  id: "1",
  docNo: "Z-1",
  status: "posted",
} as unknown as Sale;

// INV-SALES-ACTIONS-FIXED-COLUMNS: invoice actions (details/print/edit/
// cancel) sit in fixed columns; a van invoice hides edit but keeps its
// empty slot so cancel never shifts under another column.
describe("SalesTable actions fixed columns (INV-SALES-ACTIONS-FIXED-COLUMNS)", () => {
  it("van invoice keeps an empty edit slot, cancel stays in its column", () => {
    const van = { ...base, id: "2", vanTripId: 9 } as unknown as Sale;
    render(
      <SalesTable
        rows={[base, van]}
        onSelect={() => {}}
        onPrint={() => {}}
        onEdit={() => {}}
        onCancel={() => {}}
      />,
    );
    const grids = screen.getAllByTestId("sale-actions-grid");
    expect(grids).toHaveLength(2);
    for (const grid of grids) {
      expect(grid.style.display).toBe("grid");
      expect(grid.children).toHaveLength(4);
    }
    // Normal invoice: edit present in slot 3.
    expect(grids[0].children[2].textContent).toContain("تعديل");
    // Van invoice: slot 3 empty, cancel still slot 4.
    expect(grids[1].children[2].textContent).toBe("");
    expect(grids[1].children[3].textContent).toContain("إلغاء");
  });
});

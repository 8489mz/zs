import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useRequisitionCart } from "./useRequisitionCart";

vi.mock("@/shared/components/system-alert", () => ({
  toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

const warehouses = [
  { id: 1, name: "المخزن الرئيسي" },
  { id: 2, name: "مخزن فرعي" },
] as any;

function product(warehouseStocks: any[]) {
  return {
    id: 38059,
    name: "صنف التجربة",
    barcode: "",
    retailPrice: 10,
    unit: "علبة",
    totalStock: 5,
    availableQty: 5,
    warehouseStocks,
  } as any;
}

describe("useRequisitionCart source warehouse", () => {
  it("never adds a line whose source warehouse has zero available", () => {
    const { result } = renderHook(() =>
      useRequisitionCart({
        selectedWarehouseFilter: "1",
        warehouses,
        availableProducts: [],
        notes: "",
      }),
    );
    act(() => {
      result.current.handleCatalogAdd(
        product([
          {
            warehouseId: 2,
            warehouseName: "مخزن فرعي",
            qty: 5,
            reservedQty: 0,
            availableQty: 5,
          },
        ]),
      );
    });
    expect(result.current.lines).toHaveLength(0);
  });

  it("keeps source and available on the same warehouse for an existing line", () => {
    const { result } = renderHook(() =>
      useRequisitionCart({
        selectedWarehouseFilter: "all",
        warehouses,
        availableProducts: [],
        notes: "",
      }),
    );
    const prod = product([
      {
        warehouseId: 1,
        warehouseName: "المخزن الرئيسي",
        qty: 0,
        reservedQty: 0,
        availableQty: 0,
      },
      {
        warehouseId: 2,
        warehouseName: "مخزن فرعي",
        qty: 5,
        reservedQty: 0,
        availableQty: 5,
      },
    ]);
    act(() => result.current.handleCatalogAdd(prod));
    expect(result.current.lines[0].sourceWarehouseId).toBe(2);
    expect(result.current.lines[0].availableInWarehouse).toBe(5);
  });
});

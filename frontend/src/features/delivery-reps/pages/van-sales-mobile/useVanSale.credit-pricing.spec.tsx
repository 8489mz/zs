/* The phone charges a credit or partial van sale at the credit-term
 * prices the server will authorize, for the whole invoice, online and
 * offline; returning to full cash sends the current cash total. */
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestQueryClient } from "@/test/test-query-client";
import { SaleCheckoutModal, useVanSale } from "./useVanSale";

const { executeSale, offlineFallback } = vi.hoisted(() => ({
  executeSale: vi.fn(),
  offlineFallback: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: "ar" },
  }),
}));
vi.mock("@/features/delivery-reps/api/van-sales.api", () => ({
  vanSalesApi: {
    executeSale,
    recordBreadcrumb: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock("@/features/delivery-reps/utils/van-gps-cache", () => ({
  captureVanGps: vi.fn().mockResolvedValue({ lat: null, lng: null }),
  storeVanGps: vi.fn(),
}));
vi.mock("@/features/delivery-reps/offline/van-sales-offline.db", () => ({
  vanOfflineDb: {
    getPendingCount: vi.fn().mockResolvedValue(0),
    saveSnapshot: vi.fn(),
  },
}));
vi.mock(
  "@/features/delivery-reps/pages/van-sales-mobile/van-sale-offline-fallback",
  () => ({
    recordOfflineSaleFallback: offlineFallback,
  }),
);

const item = {
  productId: 1,
  productName: "صنف",
  barcode: "",
  qty: 50,
  costPrice: 0,
  retailPrice: 100,
  baseRetailPrice: 100,
  creditPrice: 110,
  offers: [],
};
const data = {
  trip: { id: 7 },
  inventory: [item],
  customers: [{ id: 3, name: "محل", balance: 0, customer_type: "cash" }],
} as never;

let sale: ReturnType<typeof useVanSale>;
function Harness() {
  sale = useVanSale({
    session: null,
    queryClient: createTestQueryClient(),
    setPendingSyncCount: () => {},
    showAlert: () => {},
    data,
    itinerary: [],
    activeVisit: null,
    handleEndVisit: () => {},
  });
  return <SaleCheckoutModal sale={sale} data={data} session={null} />;
}

function openCheckout() {
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <Harness />
    </QueryClientProvider>,
  );
  act(() => sale.setSelectedCustomerId(3));
  act(() => sale.addToCart(item));
  act(() => sale.setCheckoutModalOpen(true));
}

const cashField = () => screen.getByPlaceholderText("0.00") as HTMLInputElement;
const press = (name: RegExp | string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const confirm = () => press("تأكيد وإصدار الفاتورة");
const CREDIT_LINE = /سعر الآجل مطبق على الفاتورة كلها: 110.00 بدل 100.00/;

describe("van checkout credit-term pricing", () => {
  beforeEach(() => {
    executeSale
      .mockReset()
      .mockResolvedValue({
        docNo: "V-1",
        total: 110,
        cashPaid: 40,
        creditOwed: 70,
      });
    offlineFallback
      .mockReset()
      .mockResolvedValue({ docNo: "OFF-1", total: 110, isOffline: true });
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
  });

  it("cash, credit, cash, then partial: the final payload carries the credit prices", async () => {
    openCheckout();
    expect(cashField().value).toBe("100.00");
    press(/آجل \(بالكامل\)/);
    expect(screen.getByText(CREDIT_LINE)).toBeTruthy();
    press(/نقدي \(كاش\)/);
    expect(cashField().value).toBe("100.00");
    expect(screen.queryByText(CREDIT_LINE)).toBeNull();

    fireEvent.change(cashField(), { target: { value: "40" } });
    expect(screen.getByText(CREDIT_LINE)).toBeTruthy();
    expect(cashField().value).toBe("40");
    confirm();

    await waitFor(() => expect(executeSale).toHaveBeenCalledTimes(1));
    expect(executeSale.mock.calls[0][0]).toMatchObject({
      paymentMethod: "split",
      paidAmount: 40,
      subtotal: 110,
      discount: 0,
      items: [{ productId: 1, qty: 1, unitPrice: 110 }],
    });
    await waitFor(() => expect(sale.lastSaleReceipt).toBeTruthy());
    expect(sale.lastSaleReceipt.items[0]).toMatchObject({
      name: "صنف",
      unitPrice: 110,
      lineTotal: 110,
    });
  });

  it("back to full cash after credit sends the current cash total", async () => {
    openCheckout();
    press(/آجل \(بالكامل\)/);
    press(/نقدي \(كاش\)/);
    confirm();
    await waitFor(() => expect(executeSale).toHaveBeenCalledTimes(1));
    expect(executeSale.mock.calls[0][0]).toMatchObject({
      paymentMethod: "cash",
      paidAmount: 100,
      subtotal: 100,
      items: [{ unitPrice: 100 }],
    });
  });

  it("an offline credit sale queues the same credit prices", async () => {
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: false,
    });
    openCheckout();
    press(/آجل \(بالكامل\)/);
    confirm();
    await waitFor(() => expect(offlineFallback).toHaveBeenCalledTimes(1));
    expect(offlineFallback.mock.calls[0][0]).toMatchObject({
      paymentMethod: "credit",
      subtotal: 110,
      items: [{ unitPrice: 110 }],
    });
    expect(executeSale).not.toHaveBeenCalled();
  });
});

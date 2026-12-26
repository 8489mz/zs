import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SaleCustomerForm } from "./sale-customer-form";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_k: string, d?: string) => d ?? _k,
    i18n: { language: "ar" },
  }),
}));

const customers = [
  { id: 1, name: "ماركت السلام", balance: 1000 },
  { id: 2, name: "بقالة الأمانة", balance: 0 },
  { id: 3, name: "سوبر ماركت النور", balance: 500 },
];

function mockMobileViewport() {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

// INV-VAN-CUSTOMER-SEARCH-ONE-TAP: the sale customer picker is a search
// screen over many customers — one tap focuses (keyboard) AND shows the
// names, typing filters them. Other mobile dropdowns stay list-only.
describe("SaleCustomerForm mobile customer search (INV-VAN-CUSTOMER-SEARCH-ONE-TAP)", () => {
  it("mobile: one tap is typable (keyboard) with names visible, typing filters", () => {
    mockMobileViewport();
    render(
      <SaleCustomerForm
        customers={customers}
        newCustomerName=""
        onNewCustomerNameChange={() => {}}
        onSelectCustomer={() => {}}
      />,
    );
    const input = screen.getByRole("combobox") as HTMLInputElement;
    expect(input.readOnly).toBe(false);
    expect(input.getAttribute("inputmode")).not.toBe("none");
    fireEvent.click(input);
    expect(screen.getByText("ماركت السلام")).toBeTruthy();
    expect(screen.getByText("بقالة الأمانة")).toBeTruthy();
    fireEvent.change(input, { target: { value: "الأمانة" } });
    expect(screen.getByText("بقالة الأمانة")).toBeTruthy();
    expect(screen.queryByText("ماركت السلام")).toBeNull();
  });

  // INV-VAN-CUSTOMER-OPTION-NAME-CODE-ONLY: search options read name then
  // code only — no debt/ceiling/available hint squeezing the name out —
  // and the full name wraps instead of clipping to the code.
  it("option shows full name then code only, no debt hint, name wraps", () => {
    mockMobileViewport();
    render(
      <SaleCustomerForm
        customers={[
          {
            id: 9,
            name: "سوبر ماركت الشريف للمواد الغذائية",
            balance: 8500,
            creditLimit: 20000,
            availableCredit: 11500,
            customerCode: "8228",
            route: "عربية 9471",
          },
        ]}
        newCustomerName=""
        onNewCustomerNameChange={() => {}}
        onSelectCustomer={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("combobox"));
    const label = screen.getByText("سوبر ماركت الشريف للمواد الغذائية [8228]");
    expect(label.style.whiteSpace).toBe("normal");
    expect(screen.queryByText(/مديونيته معك/)).toBeNull();
    expect(screen.queryByText(/سقف/)).toBeNull();
    expect(screen.queryByText(/المتاح/)).toBeNull();
  });
});

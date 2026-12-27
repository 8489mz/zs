/*
 * ledger-panel-customer-payment.spec.tsx — INV-STATEMENT-CUSTOMER-PAYMENT-DETAILS.
 *
 * THE BUG (live, Emad 2026-12-26): in a customer statement the details
 * button on a van collection row (سداد عميل, COL-261226-0035) failed
 * with 'تعذر تحميل تفاصيل الفاتورة / فاتورة البيع غير موجودة.' The
 * ledger row carries entry_type 'customer_collection' and
 * reference_type 'van_collection' with reference_id = the TRIP id, so
 * inferDocumentType fell through to the entry_type check
 * ('customer_collection'.includes('customer') -> 'sale') and the trip
 * id was fed to saleById (/api/sales/<tripId>).
 *
 * WORSE THAN THE ERROR: had a sale id equalled the trip id, the button
 * would have shown an unrelated invoice.
 *
 * WHAT THIS PINS, driving the REAL LedgerPanel / documentDetailsApi /
 * AccountsInvoiceDetailCard:
 * - a van collection row is classified 'customer_payment', never
 *   'sale', and its reference is the COL document number from the note
 *   (legacy rows) -- never the trip id;
 * - an office customer payment row (reference_type 'customer_payment',
 *   reference_id = payment id) is classified 'customer_payment';
 * - clicking details calls /api/customer-payments/<ref> and NEVER
 *   /api/sales/<ref>, and the card shows the receipt itself;
 * - a sale-invoice row still routes to saleById.
 */
import "@/lib/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import {
  LedgerPanel,
  getDocumentReference,
  inferDocumentType,
} from "./LedgerPanel";
import type { Customer, CustomerLedgerEntry } from "@/types/domain";

const { httpMock } = vi.hoisted(() => ({ httpMock: vi.fn() }));

vi.mock("@/lib/http", () => ({
  http: httpMock,
}));

const VAN_COLLECTION_ROW = {
  id: "11",
  entry_type: "customer_collection",
  reference_type: "van_collection",
  reference_id: "42",
  note: "سند تحصيل نقدي ميداني بواسطة المندوب (#COL-261226-0035)",
  debit: 0,
  credit: 500,
  balance_after: 1700,
  created_at: "2026-12-26T17:18:00.000Z",
} as unknown as CustomerLedgerEntry;

const OFFICE_PAYMENT_ROW = {
  id: "12",
  entry_type: "customer_payment",
  reference_type: "customer_payment",
  reference_id: "77",
  note: "تحصيل من العميل محمصه دهب — سند قبض REC-261226-0007",
  debit: 0,
  credit: 300,
  balance_after: 1400,
  created_at: "2026-12-26T10:00:00.000Z",
} as unknown as CustomerLedgerEntry;

const SALE_ROW = {
  id: "13",
  entry_type: "sale_credit",
  reference_type: "sale",
  reference_id: "42",
  note: "فاتورة بيع S-42",
  debit: 900,
  credit: 0,
  balance_after: 2300,
  created_at: "2026-12-26T09:00:00.000Z",
} as unknown as CustomerLedgerEntry;

const PAYMENT_PAYLOAD = {
  customerPayment: {
    id: "99",
    docNo: "COL-261226-0035",
    customerId: "5",
    customerName: "محمصه دهب",
    amount: 500,
    note: "سند تحصيل نقدي ميداني بواسطة المندوب (#COL-261226-0035)",
    date: "2026-12-26T17:18:00.000Z",
    paymentChannel: "cash",
    repName: "بيتر مجدي",
    journalEntryId: "21001",
    journalNo: "JE-00021001",
  },
};

function renderPanel(entries: CustomerLedgerEntry[]) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const customer = { id: 5, name: "محمصه دهب" } as unknown as Customer;
  render(
    <QueryClientProvider client={queryClient}>
      <LedgerPanel
        title="كشف حساب عميل"
        value="5"
        onChange={() => {}}
        options={[customer]}
        emptyLabel="اختر العميل"
        entries={entries}
        search=""
        onSearchChange={() => {}}
        pagination={{
          page: 1,
          pageSize: 10,
          totalItems: entries.length,
          totalPages: 1,
        }}
        onPageChange={() => {}}
        onPageSizeChange={() => {}}
        summary={{
          totalItems: entries.length,
          debitTotal: 900,
          creditTotal: 800,
          net: 100,
          lastBalance: 1700,
        }}
        ledgerKind="customer"
      />
    </QueryClientProvider>,
  );
}

describe("customer statement payment details (INV-STATEMENT-CUSTOMER-PAYMENT-DETAILS)", () => {
  it("classifies a van collection row as customer_payment with the COL doc number, never sale/trip id", () => {
    expect(inferDocumentType(VAN_COLLECTION_ROW)).toBe("customer_payment");
    const document = getDocumentReference(VAN_COLLECTION_ROW);
    expect(document?.type).toBe("customer_payment");
    expect(document?.referenceId).toBe("COL-261226-0035");
    expect(document?.key).not.toBe("sale-42");
  });

  it("classifies an office customer payment row as customer_payment with the payment id", () => {
    expect(inferDocumentType(OFFICE_PAYMENT_ROW)).toBe("customer_payment");
    expect(getDocumentReference(OFFICE_PAYMENT_ROW)?.referenceId).toBe("77");
  });

  it("still classifies a sale-invoice row as sale", () => {
    expect(inferDocumentType(SALE_ROW)).toBe("sale");
    expect(getDocumentReference(SALE_ROW)?.referenceId).toBe("42");
  });

  it("routes a collection details click to the customer-payment read, never to saleById", async () => {
    httpMock.mockResolvedValueOnce(PAYMENT_PAYLOAD);
    renderPanel([VAN_COLLECTION_ROW]);

    fireEvent.click(
      await screen.findByRole("button", { name: "عرض التفاصيل" }),
    );

    await screen.findByText("COL-261226-0035");
    expect(await screen.findByText("JE-00021001")).toBeTruthy();
    await waitFor(() =>
      expect(httpMock).toHaveBeenCalledWith(
        "/api/customer-payments/COL-261226-0035",
      ),
    );
    expect(httpMock.mock.calls.map((call) => String(call[0]))).not.toContain(
      "/api/sales/42",
    );
  });
});

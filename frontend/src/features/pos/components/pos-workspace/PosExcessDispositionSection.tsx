import { useEffect } from "react";
import { formatCurrency } from "@/lib/format";
import type { PosWorkspaceState } from "@/features/pos/components/pos-workspace/posWorkspace.helpers";

/**
 * INV-POS-OVERPAYMENT-ACCOUNT-ALLOCATION: when tender exceeds the
 * collectible remainder (invoice minus store credit consumed first),
 * the cashier explicitly chooses cash change (default) or retaining
 * the excess on the selected customer's account. Electronic excess
 * can only go to the account, so the cash option disables itself.
 */
export function PosExcessDispositionSection({
  pos,
}: {
  pos: PosWorkspaceState;
}) {
  const total = Number(pos.totals?.total || 0);
  const storeCreditUsed = Number(
    (pos as { storeCreditUsed?: number }).storeCreditUsed || 0,
  );
  const collectibleTotal = Number(
    (pos as { collectibleTotal?: number }).collectibleTotal ??
      Math.max(0, total - storeCreditUsed),
  );
  const cashAmount = Number(pos.cashAmount || 0);
  const nonCashAmount =
    Number(pos.cardAmount || 0) + Number(pos.transferAmount || 0);
  const tenderedTotal = Math.max(
    Number(pos.paidAmount || 0),
    nonCashAmount + Math.max(cashAmount, Number(pos.tenderedAmount || 0)),
  );
  const excess = Math.max(0, tenderedTotal - collectibleTotal);
  const electronicExcess = Math.max(0, nonCashAmount - collectibleTotal);
  const hasCustomer = Boolean(String(pos.customerId || "").trim());
  const isCounter = pos.orderType !== "delivery";
  const disposition = pos.excessDisposition || "change";
  const setDisposition = pos.setExcessDisposition;

  useEffect(() => {
    if (
      electronicExcess > 0.0001 &&
      hasCustomer &&
      isCounter &&
      disposition !== "account"
    ) {
      setDisposition?.("account");
    }
  }, [electronicExcess, hasCustomer, isCounter, disposition, setDisposition]);

  if (!isCounter || (excess <= 0.0001 && storeCreditUsed <= 0.0001))
    return null;

  const priorBalance = Number(pos.selectedCustomerBalance || 0);
  const optionStyle = (
    active: boolean,
    disabled: boolean,
  ): React.CSSProperties => ({
    flex: "1 1 0",
    minWidth: 0,
    minHeight: "36px",
    padding: "6px 8px",
    borderRadius: "8px",
    border: active ? "2px solid #170e5e" : "1px solid #cbd5e1",
    background: active ? "#eef2ff" : "#ffffff",
    color: disabled ? "#94a3b8" : "#0f172a",
    fontSize: "12.5px",
    fontWeight: 700,
    cursor: disabled ? "not-allowed" : "pointer",
    boxSizing: "border-box",
  });

  return (
    <section
      data-testid="pos-excess-disposition"
      style={{
        border: "1px solid #cbd5e1",
        borderRadius: "8px",
        padding: "8px 10px",
        background: "#f8fafc",
        display: "flex",
        flexDirection: "column",
        gap: "6px",
        boxSizing: "border-box",
        width: "100%",
      }}
    >
      {storeCreditUsed > 0.0001 ? (
        <div style={{ fontSize: "12.5px", fontWeight: 700 }}>
          من رصيد سابق له: {formatCurrency(storeCreditUsed)} — المتبقي تحصيله
          الآن: {formatCurrency(collectibleTotal)}
        </div>
      ) : null}
      {excess > 0.0001 ? (
        <>
          <div style={{ fontSize: "12.5px", fontWeight: 800 }}>
            الزيادة عن الفاتورة: {formatCurrency(excess)}
            {hasCustomer && priorBalance > 0
              ? ` — الحساب السابق عليه: ${formatCurrency(priorBalance)}`
              : ""}
          </div>
          <div
            style={{
              display: "flex",
              gap: "8px",
              width: "100%",
              boxSizing: "border-box",
            }}
          >
            <button
              type="button"
              data-testid="pos-excess-change"
              style={optionStyle(
                disposition === "change",
                electronicExcess > 0.0001,
              )}
              disabled={electronicExcess > 0.0001}
              onClick={() => setDisposition?.("change")}
            >
              باقي نقدًا للعميل
            </button>
            <button
              type="button"
              data-testid="pos-excess-account"
              style={optionStyle(disposition === "account", !hasCustomer)}
              disabled={!hasCustomer}
              onClick={() => setDisposition?.("account")}
            >
              ترحيل الزيادة لحساب العميل
            </button>
          </div>
          {!hasCustomer ? (
            <div
              style={{ fontSize: "11.5px", fontWeight: 700, color: "#92400e" }}
            >
              ترحيل الزيادة لحساب العميل يتطلب اختيار عميل أولًا.
            </div>
          ) : electronicExcess > 0.0001 ? (
            <div
              style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569" }}
            >
              الزيادة الإلكترونية لا تُرد نقدًا؛ تُرحَّل لحساب العميل.
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

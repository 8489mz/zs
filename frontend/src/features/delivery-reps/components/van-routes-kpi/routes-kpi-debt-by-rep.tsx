import { useMemo, useState } from "react";
import type { SupervisorCustomerRouteItem } from "../../api/van-sales.api";
import { CurrencySymbol } from "@/shared/ui/currency-symbol";
import { formatVanDateTime } from "../../utils/van-clock";

/**
 * Supervisor-only debt split, both ways (owner order 2026-12-25):
 * customers list expands to each rep + amount (+ last sale /
 * collection), reps list expands to a grid of customer cards +
 * amounts. Data comes from the deliveryRepsAdmin supervisor
 * customer-routes endpoint — a rep never receives this payload.
 */
export function RoutesKpiDebtByRep({
  customerRoutes,
  isLoading,
}: {
  customerRoutes: SupervisorCustomerRouteItem[];
  isLoading: boolean;
}) {
  const [mode, setMode] = useState<"customers" | "reps">("customers");
  const [expandedCustomerId, setExpandedCustomerId] = useState<number | null>(
    null,
  );
  const [expandedRepId, setExpandedRepId] = useState<number | null>(null);
  const [search, setSearch] = useState("");

  const indebtedCustomers = useMemo(
    () =>
      customerRoutes
        .map((c) => ({
          ...c,
          repBalances: (c.repBalances || []).filter(
            (rb) => Number(rb.balance || 0) !== 0,
          ),
        }))
        .filter((c) => c.repBalances.length > 0 || Number(c.balance || 0) !== 0)
        .filter(
          (c) =>
            !search.trim() ||
            c.customerName.includes(search.trim()) ||
            c.repBalances.some((rb) => rb.repName.includes(search.trim())),
        )
        .sort((a, b) => Number(b.balance || 0) - Number(a.balance || 0)),
    [customerRoutes, search],
  );

  const reps = useMemo(() => {
    const byRep = new Map<
      number,
      {
        repId: number;
        repName: string;
        totalDebt: number;
        customers: Array<{
          customerId: number;
          customerName: string;
          customerCode: string;
          balance: number;
          lastSaleAt?: string | null;
          lastCollectionAt?: string | null;
        }>;
      }
    >();
    for (const c of customerRoutes) {
      for (const rb of c.repBalances || []) {
        if (Number(rb.balance || 0) === 0) continue;
        const entry = byRep.get(Number(rb.repId)) || {
          repId: Number(rb.repId),
          repName: rb.repName,
          totalDebt: 0,
          customers: [],
        };
        entry.totalDebt += Number(rb.balance || 0);
        entry.customers.push({
          customerId: c.customerId,
          customerName: c.customerName,
          customerCode: c.customerCode,
          balance: Number(rb.balance || 0),
          lastSaleAt: rb.lastSaleAt,
          lastCollectionAt: rb.lastCollectionAt,
        });
        byRep.set(Number(rb.repId), entry);
      }
    }
    return Array.from(byRep.values())
      .map((r) => ({
        ...r,
        customers: r.customers.sort((a, b) => b.balance - a.balance),
      }))
      .filter(
        (r) =>
          !search.trim() ||
          r.repName.includes(search.trim()) ||
          r.customers.some((c) => c.customerName.includes(search.trim())),
      )
      .sort((a, b) => b.totalDebt - a.totalDebt);
  }, [customerRoutes, search]);

  const money = (v: number) =>
    Number(v || 0).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  return (
    <div
      dir="rtl"
      style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        padding: "14px 16px",
        display: "flex",
        flexDirection: "column",
        gap: "12px",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "8px",
          flexWrap: "wrap",
        }}
      >
        <strong style={{ fontSize: "14px", color: "#0f172a" }}>
          مديونية العملاء مقسمة على المناديب
        </strong>
        <span style={{ fontSize: "11px", color: "#64748b" }}>للمشرف فقط</span>
        <div style={{ display: "flex", gap: "6px", marginInlineStart: "auto" }}>
          {(
            [
              ["customers", "حسب العميل"],
              ["reps", "حسب المندوب"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setMode(key)}
              style={{
                padding: "6px 14px",
                borderRadius: "8px",
                border:
                  mode === key ? "1px solid #170e5e" : "1px solid #cbd5e1",
                background: mode === key ? "#170e5e" : "#ffffff",
                color: mode === key ? "#ffffff" : "#475569",
                fontSize: "12px",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="ابحث باسم العميل أو المندوب"
          style={{
            height: "32px",
            padding: "0 10px",
            borderRadius: "8px",
            border: "1px solid #cbd5e1",
            fontSize: "12px",
            flex: "1 1 180px", maxWidth: "100%", minWidth: 0, boxSizing: "border-box",
          }}
        />
      </div>

      {isLoading ? (
        <div
          style={{
            padding: "32px",
            textAlign: "center",
            color: "#64748b",
            fontWeight: 700,
          }}
        >
          جاري تحميل المديونيات...
        </div>
      ) : mode === "customers" ? (
        indebtedCustomers.length === 0 ? (
          <div
            style={{ padding: "32px", textAlign: "center", color: "#94a3b8" }}
          >
            لا توجد مديونيات على العملاء
          </div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(260px, 100%), 1fr))", gap: "10px", alignItems: "start" }}>
            {indebtedCustomers.map((c) => {
              const expanded = expandedCustomerId === c.customerId;
              return (
                <div
                  key={c.customerId}
                  style={{
                    border: "1px solid #e2e8f0",
                    borderRadius: "10px",
                    overflow: "hidden",
                  }}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedCustomerId(expanded ? null : c.customerId)
                    }
                    style={{
                      width: "100%",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "10px",
                      flexWrap: "wrap",
                      boxSizing: "border-box",
                      padding: "10px 14px",
                      background: "#f8fafc",
                      border: "none",
                      cursor: "pointer",
                      fontSize: "13px",
                    }}
                  >
                    <span style={{ fontWeight: 800, color: "#0f172a", minWidth: 0, overflowWrap: "anywhere", textAlign: "start" }}>
                      {c.customerName}
                      <span
                        style={{
                          color: "#64748b",
                          fontWeight: 600,
                          fontSize: "11px",
                        }}
                      >
                        {" "}
                        ({c.customerCode}) • {c.repBalances.length} مندوب
                      </span>
                    </span>
                    <span
                      style={{
                        fontWeight: 800,
                        color:
                          Number(c.balance || 0) > 0 ? "#b91c1c" : "#15803d",
                      }}
                    >
                      إجمالي: {money(Number(c.balance || 0))} <CurrencySymbol />{" "}
                      {expanded ? "▲" : "▼"}
                    </span>
                  </button>
                  {expanded && (
                    <div style={{ display: "flex", flexDirection: "column" }}>
                      {c.repBalances.map((rb) => (
                        <div
                          key={`${c.customerId}-${rb.repId}`}
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: "10px",
                            padding: "8px 14px",
                            borderTop: "1px solid #f1f5f9",
                            fontSize: "12.5px",
                          }}
                        >
                          <span>
                            <strong style={{ color: "#0f172a" }}>
                              {rb.repName}
                            </strong>
                            <span
                              style={{
                                display: "block",
                                fontSize: "10.5px",
                                color: "#64748b",
                              }}
                            >
                              آخر بيع:{" "}
                              {rb.lastSaleAt
                                ? formatVanDateTime(rb.lastSaleAt)
                                : "—"}{" "}
                              • آخر تحصيل:{" "}
                              {rb.lastCollectionAt
                                ? formatVanDateTime(rb.lastCollectionAt)
                                : "—"}
                            </span>
                          </span>
                          <span style={{ minWidth: 110 }}>
                            <strong style={{ color: "#be123c", whiteSpace: "nowrap", display: "block", textAlign: "end" }}>
                              {money(Number(rb.balance || 0))} <CurrencySymbol />
                            </strong>
                            <span style={{ display: "block", height: 6, background: "#fee2e2", borderRadius: 3, marginTop: 3 }}>
                              <span style={{ display: "block", height: 6, borderRadius: 3, background: "#be123c", width: `${Math.min(100, Math.abs(Number(c.balance || 0)) > 0 ? (Math.abs(Number(rb.balance || 0)) / Math.abs(Number(c.balance || 0))) * 100 : 0)}%` }} />
                            </span>
                          </span>
                        </div>
                      ))}
                      {Number(c.unassignedBalance || 0) !== 0 && (
                        <div
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            padding: "8px 14px",
                            borderTop: "1px solid #f1f5f9",
                            fontSize: "12.5px",
                            color: "#92400e",
                          }}
                        >
                          <span>غير موزعة على مندوب (رصيد افتتاحي/قديم)</span>
                          <strong>
                            {money(Number(c.unassignedBalance || 0))}{" "}
                            <CurrencySymbol />
                          </strong>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )
      ) : reps.length === 0 ? (
        <div style={{ padding: "32px", textAlign: "center", color: "#94a3b8" }}>
          لا توجد مديونيات على المناديب
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(260px, 100%), 1fr))", gap: "10px", alignItems: "start" }}>
          {reps.map((r) => {
            const expanded = expandedRepId === r.repId;
            return (
              <div
                key={r.repId}
                style={{
                  border: "1px solid #e2e8f0",
                  borderRadius: "10px",
                  overflow: "hidden",
                }}
              >
                <button
                  type="button"
                  onClick={() => setExpandedRepId(expanded ? null : r.repId)}
                  style={{
                    width: "100%",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    padding: "10px 14px",
                    background: "#f8fafc",
                    border: "none",
                    cursor: "pointer",
                    fontSize: "13px",
                  }}
                >
                  <span style={{ fontWeight: 800, color: "#0f172a", minWidth: 0, overflowWrap: "anywhere", textAlign: "start" }}>
                    {r.repName}
                    <span
                      style={{
                        color: "#64748b",
                        fontWeight: 600,
                        fontSize: "11px",
                      }}
                    >
                      {" "}
                      • {r.customers.length} عميل مديون
                    </span>
                  </span>
                  <span style={{ fontWeight: 800, color: "#b91c1c" }}>
                    إجمالي مديونيته: {money(r.totalDebt)} <CurrencySymbol />{" "}
                    {expanded ? "▲" : "▼"}
                  </span>
                </button>
                {expanded && (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns:
                        "repeat(auto-fill, minmax(min(220px, 100%), 1fr))",
                      gap: "8px",
                      padding: "12px 14px",
                    }}
                  >
                    {r.customers.map((c) => (
                      <div
                        key={`${r.repId}-${c.customerId}`}
                        style={{
                          border: "1px solid #fecdd3",
                          background: "#fff1f2",
                          borderRadius: "10px",
                          padding: "10px 12px",
                        }}
                      >
                        <div
                          style={{
                            fontWeight: 800,
                            fontSize: "12.5px",
                            color: "#0f172a",
                          }}
                        >
                          {c.customerName}
                          <span
                            style={{
                              color: "#64748b",
                              fontWeight: 600,
                              fontSize: "10.5px",
                            }}
                          >
                            {" "}
                            ({c.customerCode})
                          </span>
                        </div>
                        <div
                          style={{
                            fontWeight: 900,
                            fontSize: "15px",
                            color: "#be123c",
                            margin: "4px 0",
                          }}
                        >
                          {money(c.balance)} <CurrencySymbol />
                        </div>
                        <div style={{ fontSize: "10.5px", color: "#64748b" }}>
                          آخر بيع:{" "}
                          {c.lastSaleAt ? formatVanDateTime(c.lastSaleAt) : "—"}
                          <br />
                          آخر تحصيل:{" "}
                          {c.lastCollectionAt
                            ? formatVanDateTime(c.lastCollectionAt)
                            : "—"}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

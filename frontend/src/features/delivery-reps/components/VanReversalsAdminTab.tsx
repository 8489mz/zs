import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/shared/ui/button";
import { StandardDialog } from "@/shared/components/StandardDialog";
import { toast } from "@/shared/components/system-alert";
import { getGlobalCurrencySymbol } from "@/lib/currencies";
import { vanSalesApi } from "../api/van-sales.api";
import { deliveryRepsApi } from "@/shared/api/delivery-reps.api";
import type {
  VanDiscountableInvoice,
  VanReversalItem,
  VanReversibleCollection,
} from "../api/van-sales/van-sales-types-b";
import {
  normalizeReclassifiableChannel,
  VanReclassifyCollectionModal,
  type VanReclassifyTarget,
} from "./VanReclassifyCollectionModal";

const KIND_LABELS: Record<VanReversalItem["kind"], string> = {
  invoice_cancel: "فاتورة ملغية",
  field_return: "مرتجع معتمد",
  payment_reversal: "دفعة معكوسة",
  late_discount: "خصم لاحق معتمد",
};

const PAYMENT_TYPE_LABELS: Record<string, string> = {
  cash: "نقدي",
  credit: "آجل",
  split: "مجزأة",
  card: "كارت",
  instapay: "إنستاباي",
  vodafone_cash: "فودافون كاش",
};

const REASON_LABELS: Record<string, string> = {
  damaged: "بضاعة تالفة / كسر",
  expired: "منتهية الصلاحية",
  manufacturing_defect: "عيب صناعة / تعبئة",
  stagnant: "بضاعة راكدة",
  order_mismatch: "خطأ في التوريد",
  customer_request: "رغبة العميل / رفض",
};

function formatAt(at: string | null): string {
  if (!at) return "—";
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("ar-EG", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/**
 * INV-VAN-PAYMENT-REVERSAL-AUDIT: the one reversals page —
 * cancelled invoices, approved returns, reversed collections with
 * date/time, rep, customer, actor and reason, filterable by type,
 * date range, rep, customer and actor. Recent open-trip
 * collections carry the supervisor reverse action (password +
 * mandatory reason); the original payment is never deleted.
 */
export function VanReversalsAdminTab() {
  const queryClient = useQueryClient();
  const [type, setType] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [rep, setRep] = useState("");
  const [customer, setCustomer] = useState("");
  const [actor, setActor] = useState("");
  const [reversing, setReversing] = useState<VanReversibleCollection | null>(
    null,
  );
  const [reclassifyTarget, setReclassifyTarget] =
    useState<VanReclassifyTarget | null>(null);
  const [reason, setReason] = useState("");
  const [password, setPassword] = useState("");
  const [discounting, setDiscounting] = useState<VanDiscountableInvoice | null>(
    null,
  );
  const [discountAmount, setDiscountAmount] = useState("");
  const [discountReason, setDiscountReason] = useState("");
  const [discountPassword, setDiscountPassword] = useState("");

  const { data, isLoading } = useQuery({
    queryKey: ["van-admin-reversals", type, from, to, rep, customer, actor],
    queryFn: () =>
      vanSalesApi.getReversals({
        type,
        from: from || undefined,
        to: to || undefined,
        rep: rep || undefined,
        customer: customer || undefined,
        actor: actor || undefined,
      }),
  });
  // INV-REVERSALS-REP-DROPDOWN-CUSTOMER-AUTOCOMPLETE: the rep filter
  // is a dropdown of the registered van reps (never free text — a
  // typo silently filtered everything out); the customer filter
  // suggests matching customers from the supervisor customer list
  // as the supervisor types, and picking one filters by its name.
  const { data: repsData } = useQuery({
    queryKey: ["delivery-reps"],
    queryFn: () => deliveryRepsApi.list(),
  });
  const repOptions = (Array.isArray(repsData) ? repsData : []).filter(
    (r) =>
      r &&
      r.name &&
      (r.is_van_rep ||
        r.rep_type === "van" ||
        r.rep_type === "both" ||
        (!r.rep_type && r.is_van_rep === undefined)),
  );
  const { data: customerSuggestions } = useQuery({
    queryKey: ["reversals-customer-suggestions", customer.trim()],
    queryFn: () =>
      vanSalesApi.getSupervisorCustomerRoutes({ search: customer.trim() }),
    enabled: customer.trim().length >= 1,
  });
  const items = data?.items || [];
  const collections = data?.collections || [];
  const invoices = data?.invoices || [];
  const monthlyCounts = data?.monthlyCounts || [];

  const reverseMutation = useMutation({
    mutationFn: () => {
      if (!reversing) throw new Error("اختر الدفعة أولاً");
      if (reason.trim().length < 3) throw new Error("سبب عكس الدفعة إجباري");
      if (!password.trim()) throw new Error("أدخل كلمة مرور المشرف");
      return vanSalesApi.reverseFieldCollection(reversing.id, {
        supervisorPassword: password,
        reason: reason.trim(),
      });
    },
    onSuccess: (res) => {
      toast.success(`تم عكس الدفعة ${res.receiptNo} وإعادة المبلغ إلى رصيد العميل.`);
      setReversing(null);
      setReason("");
      setPassword("");
      queryClient.invalidateQueries({ queryKey: ["van-admin-reversals"] });
    },
    onError: (err: any) => toast.error(err?.message || "تعذر عكس الدفعة"),
  });

  const grantMutation = useMutation({
    mutationFn: () => {
      if (!discounting) throw new Error("اختر الفاتورة أولاً");
      const amount = Number(discountAmount);
      if (!(amount > 0)) throw new Error("اكتب قيمة الخصم اللاحق");
      if (amount > discounting.remaining)
        throw new Error(
          `الخصم أكبر من المتبقي القابل للخصم على الفاتورة (${discounting.remaining})`,
        );
      if (discountReason.trim().length < 3)
        throw new Error("سبب الخصم اللاحق إجباري");
      if (!discountPassword.trim()) throw new Error("أدخل كلمة مرور المشرف");
      return vanSalesApi.grantLateDiscount(discounting.id, {
        amount,
        supervisorPassword: discountPassword,
        reason: discountReason.trim(),
        clientTxId: `late-discount-${discounting.id}-${Date.now()}`,
      });
    },
    onSuccess: (res) => {
      toast.success(
        `تم منح خصم لاحق بقيمة ${res.amount} على الفاتورة ${res.docNo} وتخفيض النقدية المتوقعة بنفس القيمة.`,
      );
      setDiscounting(null);
      setDiscountAmount("");
      setDiscountReason("");
      setDiscountPassword("");
      queryClient.invalidateQueries({ queryKey: ["van-admin-reversals"] });
    },
    onError: (err: any) => toast.error(err?.message || "تعذر منح الخصم اللاحق"),
  });

  const inputStyle: React.CSSProperties = {
    height: "36px",
    border: "1px solid #cbd5e1",
    borderRadius: "8px",
    padding: "0 10px",
    fontSize: "12.5px",
    backgroundColor: "#f8fafc",
    boxSizing: "border-box",
    minWidth: 0,
    width: "100%",
  };

  const card: React.CSSProperties = {
    backgroundColor: "#ffffff",
    border: "1px solid #e2e8f0",
    borderRadius: "14px",
    padding: "16px",
    display: "flex",
    flexDirection: "column",
    gap: "12px",
    minWidth: 0,
    boxShadow: "0 1px 3px rgba(15,23,42,0.05)",
  };
  const th: React.CSSProperties = {
    padding: "9px 10px",
    fontWeight: 800,
    color: "#334155",
    borderBottom: "2px solid #e2e8f0",
    whiteSpace: "nowrap",
  };
  const td: React.CSSProperties = { padding: "9px 10px", color: "#0f172a" };
  const table: React.CSSProperties = {
    width: "100%",
    borderCollapse: "collapse",
    fontSize: "12.5px",
  };
  const sectionHead = (
    num: string,
    title: string,
    desc: string,
    count: number,
    accent: string,
  ) => (
    <div style={{ display: "flex", gap: "10px", alignItems: "flex-start" }}>
      <span
        style={{
          flexShrink: 0,
          width: "28px",
          height: "28px",
          borderRadius: "50%",
          backgroundColor: accent,
          color: "#fff",
          fontWeight: 900,
          fontSize: "14px",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {num}
      </span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 900, fontSize: "15px", color: "#0f172a" }}>
          {title}
        </div>
        <div style={{ fontSize: "12px", color: "#64748b", marginTop: "2px" }}>
          {desc}
        </div>
      </div>
      <span
        style={{
          flexShrink: 0,
          backgroundColor: "#f1f5f9",
          border: "1px solid #e2e8f0",
          borderRadius: "999px",
          padding: "3px 12px",
          fontSize: "12px",
          fontWeight: 800,
          color: "#334155",
        }}
      >
        {count}
      </span>
    </div>
  );
  const kindPill = (kind: VanReversalItem["kind"]) => {
    const colors: Record<string, [string, string]> = {
      invoice_cancel: ["#fef2f2", "#b91c1c"],
      field_return: ["#fff7ed", "#c2410c"],
      payment_reversal: ["#eff6ff", "#1d4ed8"],
      late_discount: ["#f0fdf4", "#15803d"],
    };
    const [bg, fg] = colors[kind];
    return (
      <span
        style={{
          backgroundColor: bg,
          color: fg,
          borderRadius: "999px",
          padding: "3px 10px",
          fontWeight: 800,
          fontSize: "11.5px",
          whiteSpace: "nowrap",
        }}
      >
        {KIND_LABELS[kind]}
      </span>
    );
  };
  const emptyRow = (cols: number, text: string) => (
    <tr>
      <td
        colSpan={cols}
        style={{ padding: "20px", textAlign: "center", color: "#94a3b8" }}
      >
        {isLoading ? "جاري التحميل…" : text}
      </td>
    </tr>
  );
  const filterField = (label: string, field: React.ReactNode) => (
    <label
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "4px",
        fontSize: "11.5px",
        fontWeight: 800,
        color: "#475569",
        minWidth: 0,
      }}
    >
      {label}
      {field}
    </label>
  );
  const filtersActive = Boolean(
    type !== "all" || from || to || rep || customer || actor,
  );

  return (
    <div
      dir="rtl"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "18px",
        minWidth: 0,
      }}
    >
      <div>
        <div style={{ fontWeight: 900, fontSize: "17px", color: "#0f172a" }}>
          العمليات العكسية
        </div>
        <div style={{ fontSize: "12.5px", color: "#64748b", marginTop: "3px" }}>
          سجل موحد لمتابعة العمليات العكسية ومنح الخصم اللاحق وعكس دفعات التحصيل دون حذف أي مستند أصلي.
        </div>
      </div>

      <section data-testid="reversals-section-audit" style={card}>
        {sectionHead(
          "١",
          "سجل العمليات العكسية",
          "سجل موحد للفواتير الملغاة والمرتجعات المعتمدة والدفعات المعكوسة والخصومات اللاحقة بالتاريخ والمنفّذ والسبب (للمراجعة فقط).",
          items.length,
          "#170e5e",
        )}
        <div
          style={{
            backgroundColor: "#f8fafc",
            border: "1px solid #e2e8f0",
            borderRadius: "10px",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "8px",
            }}
          >
            <span
              style={{ fontWeight: 900, fontSize: "12.5px", color: "#334155" }}
            >
              تصفية السجل
            </span>
            <Button
              type="button"
              variant="secondary"
              disabled={!filtersActive}
              onClick={() => {
                setType("all");
                setFrom("");
                setTo("");
                setRep("");
                setCustomer("");
                setActor("");
              }}
            >
              مسح الفلاتر
            </Button>
          </div>
          <div
            data-testid="reversals-filters"
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
              gap: "8px",
            }}
          >
            {filterField(
              "نوع العملية",
              <select
                aria-label="نوع العملية"
                value={type}
                onChange={(e) => setType(e.target.value)}
                style={inputStyle}
              >
                <option value="all">كل العمليات</option>
                <option value="invoice_cancel">فواتير ملغية</option>
                <option value="field_return">مرتجعات معتمدة</option>
                <option value="payment_reversal">دفعات معكوسة</option>
                <option value="late_discount">خصومات لاحقة معتمدة</option>
              </select>,
            )}
            {filterField(
              "من تاريخ",
              <input
                aria-label="من تاريخ"
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                style={inputStyle}
              />,
            )}
            {filterField(
              "إلى تاريخ",
              <input
                aria-label="إلى تاريخ"
                type="date"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                style={inputStyle}
              />,
            )}
            {filterField(
              "المندوب",
              <select
                aria-label="المندوب"
                value={rep}
                onChange={(e) => setRep(e.target.value)}
                style={inputStyle}
              >
                <option value="">كل المناديب</option>
                {repOptions.map((r) => (
                  <option key={r.id} value={r.name}>
                    {r.name}
                    {r.vehicle_plate ? ` (${r.vehicle_plate})` : ""}
                  </option>
                ))}
              </select>,
            )}
            {filterField(
              "العميل",
              <>
                <input
                  aria-label="العميل"
                  placeholder="اكتب واختار العميل"
                  value={customer}
                  onChange={(e) => setCustomer(e.target.value)}
                  list="reversals-customer-options"
                  autoComplete="off"
                  style={inputStyle}
                />
                <datalist id="reversals-customer-options">
                  {(customerSuggestions || []).map((c) => (
                    <option
                      key={c.customerId}
                      value={c.customerName}
                      label={
                        c.customerCode
                          ? `${c.customerName} [${c.customerCode}]`
                          : c.customerName
                      }
                    />
                  ))}
                </datalist>
              </>,
            )}
            {filterField(
              "مين عملها",
              <input
                aria-label="مين عملها"
                placeholder="اسم المشرف"
                value={actor}
                onChange={(e) => setActor(e.target.value)}
                style={inputStyle}
              />,
            )}
          </div>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table style={{ ...table, minWidth: "720px" }}>
            <thead>
              <tr style={{ backgroundColor: "#f8fafc", textAlign: "right" }}>
                <th style={th}>النوع</th>
                <th style={th}>المستند</th>
                <th style={th}>التاريخ والساعة</th>
                <th style={th}>المبلغ</th>
                <th style={th}>المندوب</th>
                <th style={th}>العميل</th>
                <th style={th}>مين عملها</th>
                <th style={th}>السبب</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item, i) => (
                <tr
                  key={`${item.kind}-${item.id}`}
                  style={{
                    borderTop: "1px solid #e2e8f0",
                    backgroundColor: i % 2 ? "#f8fafc" : "#ffffff",
                  }}
                >
                  <td style={td}>{kindPill(item.kind)}</td>
                  <td style={{ ...td, fontWeight: 700 }}>{item.docNo}</td>
                  <td style={{ ...td, whiteSpace: "nowrap" }}>
                    {formatAt(item.at)}
                  </td>
                  <td style={{ ...td, whiteSpace: "nowrap", fontWeight: 800 }}>
                    {item.amount.toFixed(2)} {getGlobalCurrencySymbol()}
                  </td>
                  <td style={td}>{item.repName || "—"}</td>
                  <td style={td}>{item.customerName || "—"}</td>
                  <td style={td}>{item.actorName || "—"}</td>
                  <td style={td}>
                    {REASON_LABELS[item.reason] || item.reason || "—"}
                  </td>
                </tr>
              ))}
              {items.length === 0 &&
                emptyRow(8, "لا توجد عمليات عكسية مطابقة للفلاتر")}
            </tbody>
          </table>
        </div>
        {monthlyCounts.length > 0 && (
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "6px",
              alignItems: "center",
              fontSize: "12px",
            }}
          >
            <strong style={{ color: "#334155" }}>
              العمليات العكسية هذا الشهر لكل مندوب:
            </strong>
            {monthlyCounts.map((row) => (
              <span
                key={row.repName}
                style={{
                  backgroundColor: "#eef2ff",
                  color: "#3730a3",
                  borderRadius: "999px",
                  padding: "3px 10px",
                  fontWeight: 700,
                }}
              >
                {row.repName}: {row.count}
              </span>
            ))}
          </div>
        )}
      </section>

      <section data-testid="reversals-section-discount" style={card}>
        {sectionHead(
          "٢",
          "خصم لاحق على فاتورة — رحلات مفتوحة",
          "لمنح خصم متفق عليه بعد إصدار الفاتورة وقبل إغلاق اليومية بكلمة مرور المشرف وسبب إلزامي — يُسجل كمستند مستقل دون تعديل الفاتورة ويُخصم من النقدية المتوقعة.",
          invoices.length,
          "#15803d",
        )}
        <div style={{ overflowX: "auto" }}>
          <table style={{ ...table, minWidth: "720px" }}>
            <thead>
              <tr style={{ backgroundColor: "#f0fdf4", textAlign: "right" }}>
                <th style={th}>الفاتورة</th>
                <th style={th}>التاريخ والساعة</th>
                <th style={th}>الإجمالي</th>
                <th style={th}>المتبقي للخصم</th>
                <th style={th}>الدفع</th>
                <th style={th}>المندوب</th>
                <th style={th}>العميل</th>
                <th style={th}>إجراء</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((invoice, i) => (
                <tr
                  key={invoice.id}
                  style={{
                    borderTop: "1px solid #e2e8f0",
                    backgroundColor: i % 2 ? "#f8fafc" : "#ffffff",
                  }}
                >
                  <td style={{ ...td, fontWeight: 700 }}>{invoice.docNo}</td>
                  <td style={{ ...td, whiteSpace: "nowrap" }}>
                    {formatAt(invoice.createdAt)}
                  </td>
                  <td style={{ ...td, whiteSpace: "nowrap" }}>
                    {invoice.total.toFixed(2)} {getGlobalCurrencySymbol()}
                  </td>
                  <td
                    style={{
                      ...td,
                      whiteSpace: "nowrap",
                      fontWeight: 800,
                      color: "#15803d",
                    }}
                  >
                    {invoice.remaining.toFixed(2)} {getGlobalCurrencySymbol()}
                  </td>
                  <td style={td}>
                    {PAYMENT_TYPE_LABELS[invoice.paymentType] ||
                      invoice.paymentType}
                  </td>
                  <td style={td}>{invoice.repName || "—"}</td>
                  <td style={td}>{invoice.customerName || "—"}</td>
                  <td style={td}>
                    <div style={{ display: "flex", gap: "6px", flexWrap: "nowrap" }}>
                      {(() => {
                        const eligibleCh = normalizeReclassifiableChannel(
                          invoice.paymentType,
                          invoice.paymentChannel,
                        );
                        if (!eligibleCh || invoice.granted > 0) return null;
                        return (
                          <Button
                            type="button"
                            variant="secondary"
                            onClick={() =>
                              setReclassifyTarget({
                                kind: "sale",
                                id: invoice.id,
                                docNo: invoice.docNo,
                                amount: invoice.total,
                                channel: eligibleCh,
                                customerName: invoice.customerName,
                                repName: invoice.repName,
                              })
                            }
                          >
                            تغيير القناة
                          </Button>
                        );
                      })()}
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => setDiscounting(invoice)}
                      >
                        خصم لاحق
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
              {invoices.length === 0 &&
                emptyRow(8, "لا توجد فواتير على رحلات مفتوحة")}
            </tbody>
          </table>
        </div>
      </section>

      <section data-testid="reversals-section-collections" style={card}>
        {sectionHead(
          "٣",
          "عكس دفعة تحصيل — رحلات مفتوحة",
          "لعكس دفعة تحصيل مسجلة بالخطأ بكلمة مرور المشرف وسبب إلزامي — يعيد المبلغ لرصيد العميل دون حذف المستند الأصلي.",
          collections.length,
          "#b91c1c",
        )}
        <div style={{ overflowX: "auto" }}>
          <table style={{ ...table, minWidth: "640px" }}>
            <thead>
              <tr style={{ backgroundColor: "#fef2f2", textAlign: "right" }}>
                <th style={th}>الإيصال</th>
                <th style={th}>التاريخ والساعة</th>
                <th style={th}>المبلغ</th>
                <th style={th}>المندوب</th>
                <th style={th}>العميل</th>
                <th style={th}>إجراء</th>
              </tr>
            </thead>
            <tbody>
              {collections.map((collection, i) => (
                <tr
                  key={collection.id}
                  style={{
                    borderTop: "1px solid #e2e8f0",
                    backgroundColor: i % 2 ? "#f8fafc" : "#ffffff",
                  }}
                >
                  <td style={{ ...td, fontWeight: 700 }}>
                    {collection.receiptNo}
                  </td>
                  <td style={{ ...td, whiteSpace: "nowrap" }}>
                    {formatAt(collection.createdAt)}
                  </td>
                  <td style={{ ...td, whiteSpace: "nowrap", fontWeight: 800 }}>
                    {collection.amount.toFixed(2)} {getGlobalCurrencySymbol()}
                  </td>
                  <td style={td}>{collection.repName || "—"}</td>
                  <td style={td}>{collection.customerName || "—"}</td>
                  <td style={td}>
                    <div style={{ display: "flex", gap: "6px", flexWrap: "nowrap" }}>
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() =>
                          setReclassifyTarget({
                            kind: "collection",
                            id: collection.id,
                            docNo: collection.receiptNo,
                            amount: collection.amount,
                            channel: collection.channel || "cash",
                            customerName: collection.customerName,
                            repName: collection.repName,
                          })
                        }
                      >
                        تغيير القناة
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => setReversing(collection)}
                      >
                        عكس الدفعة
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
              {collections.length === 0 &&
                emptyRow(6, "لا توجد تحصيلات على رحلات مفتوحة")}
            </tbody>
          </table>
        </div>
      </section>
      <VanReclassifyCollectionModal
        target={reclassifyTarget}
        onClose={() => setReclassifyTarget(null)}
      />
      <StandardDialog
        open={Boolean(reversing)}
        title="عكس دفعة تحصيل"
        onClose={() => setReversing(null)}
      >
        {reversing && (
          <div
            style={{ display: "flex", flexDirection: "column", gap: "10px" }}
          >
            <div style={{ fontSize: "13px" }}>
              إيصال {reversing.receiptNo} — {reversing.amount.toFixed(2)}{" "}
              {getGlobalCurrencySymbol()} من {reversing.customerName} (المندوب{" "}
              {reversing.repName}). ستُعاد مديونية العميل إلى ما كانت عليه قبل الدفعة.
            </div>
            <label style={{ fontSize: "12px", fontWeight: 700 }}>
              سبب العكس (إجباري)
              <input
                aria-label="سبب العكس"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="مثال: تسجيل دفعة مكررة بالخطأ"
                style={{ ...inputStyle, width: "100%", marginTop: "4px" }}
              />
            </label>
            <label style={{ fontSize: "12px", fontWeight: 700 }}>
              كلمة مرور المشرف
              <input
                aria-label="كلمة مرور المشرف"
                type="password"
                autoComplete="new-password"
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                style={{ ...inputStyle, width: "100%", marginTop: "4px" }}
              />
            </label>
            <Button
              type="button"
              variant="primary"
              disabled={
                reverseMutation.isPending ||
                reason.trim().length < 3 ||
                !password.trim()
              }
              onClick={() => reverseMutation.mutate()}
            >
              تأكيد عكس الدفعة
            </Button>
          </div>
        )}
      </StandardDialog>

      <StandardDialog
        open={Boolean(discounting)}
        title="منح خصم لاحق على فاتورة"
        onClose={() => setDiscounting(null)}
      >
        {discounting && (
          <div
            style={{ display: "flex", flexDirection: "column", gap: "10px" }}
          >
            <div style={{ fontSize: "13px" }}>
              فاتورة {discounting.docNo} — إجماليها{" "}
              {discounting.total.toFixed(2)} {getGlobalCurrencySymbol()} (
              {PAYMENT_TYPE_LABELS[discounting.paymentType] ||
                discounting.paymentType}
              ) للعميل {discounting.customerName} (المندوب {discounting.repName}
              ). المتبقي القابل للخصم {discounting.remaining.toFixed(2)}{" "}
              {getGlobalCurrencySymbol()}. يُسجل الخصم كمستند مستقل دون تعديل الفاتورة ويُخصم من النقدية المتوقعة.
            </div>
            <label style={{ fontSize: "12px", fontWeight: 700 }}>
              قيمة الخصم اللاحق (إجباري)
              <input
                aria-label="قيمة الخصم اللاحق"
                type="text"
                inputMode="decimal"
                min="0"
                value={discountAmount}
                onChange={(e) => setDiscountAmount(e.target.value)}
                placeholder="مثال: 50"
                style={{ ...inputStyle, width: "100%", marginTop: "4px" }}
              />
            </label>
            <label style={{ fontSize: "12px", fontWeight: 700 }}>
              سبب الخصم اللاحق (إجباري)
              <input
                aria-label="سبب الخصم اللاحق"
                value={discountReason}
                onChange={(e) => setDiscountReason(e.target.value)}
                placeholder="مثال: خصم متفق عليه تجاوز سقف المندوب"
                style={{ ...inputStyle, width: "100%", marginTop: "4px" }}
              />
            </label>
            <label style={{ fontSize: "12px", fontWeight: 700 }}>
              كلمة مرور المشرف
              <input
                aria-label="كلمة مرور المشرف للخصم"
                type="password"
                autoComplete="new-password"
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                value={discountPassword}
                onChange={(e) => setDiscountPassword(e.target.value)}
                style={{ ...inputStyle, width: "100%", marginTop: "4px" }}
              />
            </label>
            <Button
              type="button"
              variant="primary"
              disabled={
                grantMutation.isPending ||
                !(Number(discountAmount) > 0) ||
                Number(discountAmount) > discounting.remaining ||
                discountReason.trim().length < 3 ||
                !discountPassword.trim()
              }
              onClick={() => grantMutation.mutate()}
            >
              تأكيد الخصم اللاحق
            </Button>
          </div>
        )}
      </StandardDialog>
    </div>
  );
}

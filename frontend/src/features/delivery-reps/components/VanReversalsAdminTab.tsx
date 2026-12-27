import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/shared/ui/button";
import { StandardDialog } from "@/shared/components/StandardDialog";
import { toast } from "@/shared/components/system-alert";
import { getGlobalCurrencySymbol } from "@/lib/currencies";
import { vanSalesApi } from "../api/van-sales.api";
import type {
  VanDiscountableInvoice,
  VanReversalItem,
  VanReversibleCollection,
} from "../api/van-sales/van-sales-types-b";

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
  const [reason, setReason] = useState("");
  const [password, setPassword] = useState("");
  const [discounting, setDiscounting] =
    useState<VanDiscountableInvoice | null>(null);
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
      toast.success(`اتعكست الدفعة ${res.receiptNo} ورجعت مديونية العميل`);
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
        `اتمنح خصم لاحق ${res.amount} على الفاتورة ${res.docNo} — الكاش المتوقع من المندوب قل بنفس القيمة`,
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

  return (
    <div
      dir="rtl"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "14px",
        minWidth: 0,
      }}
    >
      <div style={{ fontWeight: 900, fontSize: "15px" }}>العمليات العكسية</div>
      <div style={{ fontSize: "12px", color: "#64748b" }}>
        فواتير ملغية ومرتجعات معتمدة ودفعات معكوسة وخصومات لاحقة معتمدة —
        بالتاريخ والساعة والمندوب والعميل ومين عمل العملية وسببها.
      </div>

      <div
        data-testid="reversals-filters"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
          gap: "8px",
        }}
      >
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
        </select>
        <input
          aria-label="من تاريخ"
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          style={inputStyle}
        />
        <input
          aria-label="إلى تاريخ"
          type="date"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          style={inputStyle}
        />
        <input
          aria-label="المندوب"
          placeholder="المندوب"
          value={rep}
          onChange={(e) => setRep(e.target.value)}
          style={inputStyle}
        />
        <input
          aria-label="العميل"
          placeholder="العميل"
          value={customer}
          onChange={(e) => setCustomer(e.target.value)}
          style={inputStyle}
        />
        <input
          aria-label="مين عملها"
          placeholder="مين عملها"
          value={actor}
          onChange={(e) => setActor(e.target.value)}
          style={inputStyle}
        />
      </div>

      <div style={{ overflowX: "auto" }}>
        <table
          style={{
            width: "100%",
            borderCollapse: "collapse",
            fontSize: "12.5px",
            minWidth: "720px",
          }}
        >
          <thead>
            <tr style={{ backgroundColor: "#f1f5f9", textAlign: "right" }}>
              <th style={{ padding: "8px" }}>النوع</th>
              <th style={{ padding: "8px" }}>المستند</th>
              <th style={{ padding: "8px" }}>التاريخ والساعة</th>
              <th style={{ padding: "8px" }}>المبلغ</th>
              <th style={{ padding: "8px" }}>المندوب</th>
              <th style={{ padding: "8px" }}>العميل</th>
              <th style={{ padding: "8px" }}>مين عملها</th>
              <th style={{ padding: "8px" }}>السبب</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr
                key={`${item.kind}-${item.id}`}
                style={{ borderTop: "1px solid #e2e8f0" }}
              >
                <td style={{ padding: "8px", fontWeight: 700 }}>
                  {KIND_LABELS[item.kind]}
                </td>
                <td style={{ padding: "8px" }}>{item.docNo}</td>
                <td style={{ padding: "8px", whiteSpace: "nowrap" }}>
                  {formatAt(item.at)}
                </td>
                <td style={{ padding: "8px", whiteSpace: "nowrap" }}>
                  {item.amount.toFixed(2)} {getGlobalCurrencySymbol()}
                </td>
                <td style={{ padding: "8px" }}>{item.repName || "—"}</td>
                <td style={{ padding: "8px" }}>{item.customerName || "—"}</td>
                <td style={{ padding: "8px" }}>{item.actorName || "—"}</td>
                <td style={{ padding: "8px" }}>
                  {REASON_LABELS[item.reason] || item.reason || "—"}
                </td>
              </tr>
            ))}
            {!isLoading && items.length === 0 && (
              <tr>
                <td
                  colSpan={8}
                  style={{
                    padding: "16px",
                    textAlign: "center",
                    color: "#64748b",
                  }}
                >
                  مفيش عمليات عكسية مطابقة
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {monthlyCounts.length > 0 && (
        <div style={{ fontSize: "12.5px", color: "#334155" }}>
          <strong>عمليات عكسية الشهر ده لكل مندوب:</strong>{" "}
          {monthlyCounts.map((row) => `${row.repName}: ${row.count}`).join("، ")}
        </div>
      )}

      <div style={{ fontWeight: 900, fontSize: "14px", marginTop: "6px" }}>
        فواتير رحلات مفتوحة — خصم لاحق
      </div>
      <div style={{ fontSize: "12px", color: "#64748b" }}>
        المندوب اتفق على خصم ومعرفش يعمله فطلّع الفاتورة بسعرها وحصّل أقل؟
        امنح الخصم من هنا بكلمة مرور المشرف وسبب إجباري — الفاتورة ما
        بتتعدلش، والكاش المتوقع من المندوب بيقل بقيمة الخصم فالدرج ما
        يعجزش. لازم قبل قفل اليومية.
      </div>
      <div style={{ overflowX: "auto" }}>
        <table
          style={{
            width: "100%",
            borderCollapse: "collapse",
            fontSize: "12.5px",
            minWidth: "720px",
          }}
        >
          <thead>
            <tr style={{ backgroundColor: "#f1f5f9", textAlign: "right" }}>
              <th style={{ padding: "8px" }}>الفاتورة</th>
              <th style={{ padding: "8px" }}>التاريخ والساعة</th>
              <th style={{ padding: "8px" }}>الإجمالي</th>
              <th style={{ padding: "8px" }}>المتبقي للخصم</th>
              <th style={{ padding: "8px" }}>الدفع</th>
              <th style={{ padding: "8px" }}>المندوب</th>
              <th style={{ padding: "8px" }}>العميل</th>
              <th style={{ padding: "8px" }}>إجراء</th>
            </tr>
          </thead>
          <tbody>
            {invoices.map((invoice) => (
              <tr key={invoice.id} style={{ borderTop: "1px solid #e2e8f0" }}>
                <td style={{ padding: "8px" }}>{invoice.docNo}</td>
                <td style={{ padding: "8px", whiteSpace: "nowrap" }}>
                  {formatAt(invoice.createdAt)}
                </td>
                <td style={{ padding: "8px", whiteSpace: "nowrap" }}>
                  {invoice.total.toFixed(2)} {getGlobalCurrencySymbol()}
                </td>
                <td style={{ padding: "8px", whiteSpace: "nowrap" }}>
                  {invoice.remaining.toFixed(2)} {getGlobalCurrencySymbol()}
                </td>
                <td style={{ padding: "8px" }}>
                  {PAYMENT_TYPE_LABELS[invoice.paymentType] || invoice.paymentType}
                </td>
                <td style={{ padding: "8px" }}>{invoice.repName || "—"}</td>
                <td style={{ padding: "8px" }}>{invoice.customerName || "—"}</td>
                <td style={{ padding: "8px" }}>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setDiscounting(invoice)}
                  >
                    خصم لاحق
                  </Button>
                </td>
              </tr>
            ))}
            {!isLoading && invoices.length === 0 && (
              <tr>
                <td
                  colSpan={8}
                  style={{ padding: "16px", textAlign: "center", color: "#64748b" }}
                >
                  مفيش فواتير على رحلات مفتوحة
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div style={{ fontWeight: 900, fontSize: "14px", marginTop: "6px" }}>
        تحصيلات حديثة على رحلات مفتوحة
      </div>
      <div style={{ fontSize: "12px", color: "#64748b" }}>
        دفعة اتسجلت مرتين أو بالغلط؟ اعكسها من هنا بكلمة مرور المشرف وسبب إجباري
        — الأصل ما بيتمسحش.
      </div>
      <div style={{ overflowX: "auto" }}>
        <table
          style={{
            width: "100%",
            borderCollapse: "collapse",
            fontSize: "12.5px",
            minWidth: "640px",
          }}
        >
          <thead>
            <tr style={{ backgroundColor: "#f1f5f9", textAlign: "right" }}>
              <th style={{ padding: "8px" }}>الإيصال</th>
              <th style={{ padding: "8px" }}>التاريخ والساعة</th>
              <th style={{ padding: "8px" }}>المبلغ</th>
              <th style={{ padding: "8px" }}>المندوب</th>
              <th style={{ padding: "8px" }}>العميل</th>
              <th style={{ padding: "8px" }}>إجراء</th>
            </tr>
          </thead>
          <tbody>
            {collections.map((collection) => (
              <tr
                key={collection.id}
                style={{ borderTop: "1px solid #e2e8f0" }}
              >
                <td style={{ padding: "8px" }}>{collection.receiptNo}</td>
                <td style={{ padding: "8px", whiteSpace: "nowrap" }}>
                  {formatAt(collection.createdAt)}
                </td>
                <td style={{ padding: "8px", whiteSpace: "nowrap" }}>
                  {collection.amount.toFixed(2)} {getGlobalCurrencySymbol()}
                </td>
                <td style={{ padding: "8px" }}>{collection.repName || "—"}</td>
                <td style={{ padding: "8px" }}>
                  {collection.customerName || "—"}
                </td>
                <td style={{ padding: "8px" }}>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setReversing(collection)}
                  >
                    عكس الدفعة
                  </Button>
                </td>
              </tr>
            ))}
            {!isLoading && collections.length === 0 && (
              <tr>
                <td
                  colSpan={6}
                  style={{
                    padding: "16px",
                    textAlign: "center",
                    color: "#64748b",
                  }}
                >
                  مفيش تحصيلات على رحلات مفتوحة
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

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
              {reversing.repName}). مديونية العميل هترجع زي ما كانت.
            </div>
            <label style={{ fontSize: "12px", fontWeight: 700 }}>
              سبب العكس (إجباري)
              <input
                aria-label="سبب العكس"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="مثال: اتسجلت مرتين بالغلط"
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
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            <div style={{ fontSize: "13px" }}>
              فاتورة {discounting.docNo} — إجماليها {discounting.total.toFixed(2)}{" "}
              {getGlobalCurrencySymbol()} (
              {PAYMENT_TYPE_LABELS[discounting.paymentType] || discounting.paymentType}
              ) للعميل {discounting.customerName} (المندوب {discounting.repName}).
              المتبقي القابل للخصم {discounting.remaining.toFixed(2)}{" "}
              {getGlobalCurrencySymbol()}. الفاتورة ما هتتعدلش؛ الخصم هيتسجل
              مستند لوحده والكاش المتوقع من المندوب هيقل بقيمته.
            </div>
            <label style={{ fontSize: "12px", fontWeight: 700 }}>
              قيمة الخصم اللاحق (إجباري)
              <input
                aria-label="قيمة الخصم اللاحق"
                type="number"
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
                placeholder="مثال: خصم متفق عليه والمندوب معرفش يعمله عشان سقف الخصم"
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

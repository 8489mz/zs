import React, { useState } from "react";
import { Button } from "@/shared/ui/button";
import { vanSalesApi } from "@/features/delivery-reps/api/van-sales.api";

/**
 * INV-VAN-DEFERRED-STOCK-COUNT: morning count owed from last
 * night's cash-only close. Count every item, then choose: keep all
 * in the vehicle and load more on top, return all to the warehouse,
 * or return part per item. Optional timing: loading on top and
 * selling carry on; the count is cumulative on current book stock.
 */
export const DeferredCountCard: React.FC<{
  pending: {
    tripId: number;
    deferredAt: string;
    items: { productId: number; productName: string; expectedQty?: number }[];
  };
  onDone: () => void;
  showAlert: (
    type: "success" | "error" | "warning" | "info",
    message: string,
  ) => void;
}> = ({ pending, onDone, showAlert }) => {
  const [counted, setCounted] = useState<Record<number, string>>({});
  const [returnQty, setReturnQty] = useState<Record<number, string>>({});
  const [mode, setMode] = useState<"keep" | "return_all" | "return_part">(
    "keep",
  );
  const [submitting, setSubmitting] = useState(false);
  const uncounted = pending.items.filter(
    (i) => counted[i.productId] === undefined || counted[i.productId] === "",
  );

  const submit = async () => {
    if (uncounted.length > 0) {
      showAlert(
        "error",
        `لسه فيه ${uncounted.length} صنف ما اتعدّش — عدّ كل الأصناف الأول`,
      );
      return;
    }
    setSubmitting(true);
    try {
      const res = await vanSalesApi.resolveDeferredStockCount({
        countedStock: pending.items.map((i) => ({
          productId: i.productId,
          countedQty: Number(counted[i.productId]),
        })),
        returnMode: mode,
        returnStock:
          mode === "return_part"
            ? pending.items
                .map((i) => ({
                  productId: i.productId,
                  qty: Number(returnQty[i.productId] || 0),
                }))
                .filter((r) => r.qty > 0)
            : undefined,
      });
      showAlert(
        "success",
        res.shortageCost > 0
          ? `تم الجرد — عجز بضاعة ${res.shortageCost} مسجل على المندوب للمراجعة`
          : "تم الجرد بنجاح",
      );
      onDone();
    } catch (err: any) {
      showAlert("error", err?.message || "فشل إرسال الجرد");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        backgroundColor: "#ffffff",
        borderRadius: "16px",
        border: "1px solid #bfdbfe",
        padding: "16px",
      }}
    >
      <h3
        style={{
          fontSize: "15px",
          fontWeight: 800,
          color: "#0f172a",
          margin: "0 0 4px",
        }}
      >
        جرد معلّق — بضاعة السيارة ({pending.items.length} صنف)
      </h3>
      <p
        style={{
          fontSize: "12px",
          color: "#64748b",
          margin: "0 0 12px",
          lineHeight: 1.5,
        }}
      >
        الجرد ده اختياري التوقيت ومش بيوقف الشغل: تقدر تحمّل فوق البضاعة
        وتبيع عادي، ولما تجرد في أي وقت هيتقارن بكل اللي في العربية دلوقتي.
        بعد العدّ اختار: تفضل في العربية، ولا ترجع كلها للمخزن، ولا جزء منها.
      </p>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "8px",
          maxHeight: "320px",
          overflowY: "auto",
        }}
      >
        {pending.items.map((item) => (
          <div
            key={item.productId}
            style={{ display: "flex", alignItems: "center", gap: "8px" }}
          >
            <span
              style={{
                flex: 1,
                fontSize: "12.5px",
                fontWeight: 700,
                color: "#334155",
              }}
            >
              {item.productName}
              {item.expectedQty !== undefined
                ? ` (دفتري ${item.expectedQty})`
                : ""}
            </span>
            <input
              type="number"
              inputMode="numeric"
              placeholder="المعدود"
              value={counted[item.productId] ?? ""}
              onChange={(e) =>
                setCounted((prev) => ({
                  ...prev,
                  [item.productId]: e.target.value,
                }))
              }
              style={{
                width: "84px",
                height: "34px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                padding: "0 8px",
                fontSize: "13px",
              }}
            />
            {mode === "return_part" && (
              <input
                type="number"
                inputMode="numeric"
                placeholder="يرجع"
                value={returnQty[item.productId] ?? ""}
                onChange={(e) =>
                  setReturnQty((prev) => ({
                    ...prev,
                    [item.productId]: e.target.value,
                  }))
                }
                style={{
                  width: "72px",
                  height: "34px",
                  borderRadius: "8px",
                  border: "1px solid #fcd34d",
                  padding: "0 8px",
                  fontSize: "13px",
                }}
              />
            )}
          </div>
        ))}
      </div>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "6px",
          margin: "12px 0",
        }}
      >
        {(
          [
            ["keep", "إبقاء الكل في العربية وتحميل فوقه"],
            ["return_all", "إرجاع الكل للمخزن"],
            ["return_part", "إرجاع جزء للمخزن (اكتب كمية الإرجاع جنب كل صنف)"],
          ] as const
        ).map(([value, label]) => (
          <label
            key={value}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              fontSize: "12.5px",
              fontWeight: 700,
              color: "#334155",
              cursor: "pointer",
            }}
          >
            <input
              type="radio"
              name="deferredReturnMode"
              checked={mode === value}
              onChange={() => setMode(value)}
            />
            {label}
          </label>
        ))}
      </div>
      <Button
        variant="primary"
        onClick={submit}
        disabled={submitting}
        style={{ width: "100%", height: "40px", fontWeight: 800 }}
      >
        {submitting ? "جاري إرسال الجرد..." : "تأكيد الجرد"}
      </Button>
    </div>
  );
};

import { useEffect, useState } from "react";
import { Button } from "@/shared/ui/button";
import { StandardDialog } from "@/shared/components/StandardDialog";
import type { AdminReviewLine } from "./van-load-requisitions-admin-types";

export interface ReturnLoadItemDialogProps {
  line: AdminReviewLine | null;
  isPending: boolean;
  onClose: () => void;
  onConfirm: (payload: {
    productId: number;
    qty: number;
    supervisorPassword: string;
  }) => void;
}

/**
 * INV-VAN-LOAD-REVERSAL-DOCUMENT: returning an item from a
 * dispatched permit is a supervisor action on this page only —
 * quantity + supervisor password, confirmed here.
 * The permit itself is never edited; the server posts a linked
 * reversal document back to the warehouse.
 */
export function ReturnLoadItemDialog({
  line,
  isPending,
  onClose,
  onConfirm,
}: ReturnLoadItemDialogProps) {
  const remaining = line
    ? Math.max(
        0,
        Number((line.approvedQty - (line.returnedQty || 0)).toFixed(3)),
      )
    : 0;
  const [qty, setQty] = useState("");
  const [supervisorPassword, setSupervisorPassword] = useState("");

  useEffect(() => {
    if (line) {
      setQty(String(remaining));
      setSupervisorPassword("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [line?.productId]);

  if (!line) return null;
  const parsedQty = Number(qty);
  const canSubmit =
    parsedQty > 0 &&
    parsedQty <= remaining &&
    supervisorPassword.trim().length > 0 &&
    !isPending;

  const fieldStyle: React.CSSProperties = {
    width: "100%",
    padding: "9px 11px",
    border: "1px solid #cbd5e1",
    borderRadius: "8px",
    fontSize: "13px",
    boxSizing: "border-box",
  };
  const labelStyle: React.CSSProperties = {
    fontSize: "12px",
    fontWeight: 800,
    color: "#334155",
    display: "block",
    marginBottom: "5px",
  };

  return (
    <StandardDialog
      open={Boolean(line)}
      onClose={onClose}
      title="إرجاع صنف للمخزن"
      subtitle={`${line.productName} — المحمّل على العربية: ${line.approvedQty} ${line.unit || "قطعة"}${(line.returnedQty || 0) > 0 ? `، أُرجع قبل كده: ${line.returnedQty}` : ""}، المتبقي القابل للإرجاع: ${remaining}`}
      width="min(460px, 94vw)"
      maxWidth="460px"
    >
      <div
        style={{ display: "flex", flexDirection: "column", gap: "13px" }}
        dir="rtl"
      >
        <div>
          <label style={labelStyle}>الكمية المرتجعة للمخزن</label>
          <input
            inputMode="decimal"
            type="number"
            min="0"
            max={remaining}
            step="any"
            value={qty}
            onChange={(e) => setQty(e.target.value)}
            style={fieldStyle}
          />
          {parsedQty > remaining && (
            <span
              style={{ fontSize: "11px", color: "#b91c1c", fontWeight: 700 }}
            >
              الكمية أكبر من المتبقي على الإذن ({remaining})
            </span>
          )}
        </div>
        <div>
          <label style={labelStyle}>كلمة مرور المشرف للتأكيد</label>
          <input
            type="password"
            autoComplete="new-password"
            data-lpignore="true"
            data-1p-ignore="true"
            data-form-type="other"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            value={supervisorPassword}
            onChange={(e) => setSupervisorPassword(e.target.value)}
            style={fieldStyle}
          />
        </div>
        <span style={{ fontSize: "11px", color: "#64748b", lineHeight: 1.6 }}>
          الإذن الأصلي مش هيتعدل؛ هيتعمل مستند إرجاع مرتبط بيه والبضاعة ترجع
          للمخزن. الكمية اللي اتباعت من العربية ما ينفعش ترجع.
        </span>
        <div
          style={{ display: "flex", gap: "10px", justifyContent: "flex-start" }}
        >
          <Button
            type="button"
            disabled={!canSubmit}
            onClick={() =>
              onConfirm({
                productId: line.productId,
                qty: parsedQty,
                supervisorPassword,
              })
            }
          >
            {isPending ? "جاري الإرجاع..." : "تأكيد الإرجاع للمخزن"}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={onClose}
            disabled={isPending}
          >
            إلغاء
          </Button>
        </div>
      </div>
    </StandardDialog>
  );
}

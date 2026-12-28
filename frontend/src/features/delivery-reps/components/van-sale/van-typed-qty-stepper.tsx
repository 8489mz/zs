import { useLayoutEffect, useRef, useState } from "react";
import { resolveTypedQty } from "./van-cart-unit";

/**
 * INV-VAN-PICKER-TYPED-QTY: the one shared quantity stepper for the
 * van cart's three surfaces (sale-picker-dialog, VanInventoryTab,
 * sale-products) — same cart, one logic, never three copies.
 *
 * إضافة puts qty 1; tapping anywhere on the selected row except the
 * +/- buttons (see shouldOpenTypedQty) opens this input: numeric
 * keyboard (type=text, inputMode=decimal), current qty auto-selected
 * so typing overwrites it, blur/Enter saves, Escape/empty/invalid
 * reverts, explicit 0 removes, over-cap clamps to the converted cap.
 * The commit leaves as an absolute qty; the parent turns it into the
 * onUpdateCartQty delta, so pricing/cap/removal stay in the one
 * existing cart handler. +/- step 1 and never open the input.
 */
export function shouldOpenTypedQty(event: {
  target: EventTarget | null;
}): boolean {
  const el = event.target as HTMLElement | null;
  if (!el || typeof el.closest !== "function") return true;
  return !el.closest(
    "button, select, input, textarea, a, label, [data-no-typed-qty]",
  );
}

export interface VanTypedQtyStepperProps {
  qty: number;
  /** Cap already converted into the sale unit (maxQtyInSaleUnit). */
  capInSaleUnit: number;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  onCommitQty: (newQty: number) => void;
  onPlus: () => void;
  onMinus: () => void;
  plusDisabled?: boolean;
  plusTitle?: string;
  minusTitle?: string;
  buttonWidth?: number;
  buttonHeight?: number;
  fontSize?: number;
  minusGlyph?: string;
}

export function VanTypedQtyStepper({
  qty,
  capInSaleUnit,
  editing,
  onEditingChange,
  onCommitQty,
  onPlus,
  onMinus,
  plusDisabled = false,
  plusTitle,
  minusTitle,
  buttonWidth = 26,
  buttonHeight = 24,
  fontSize = 12,
  minusGlyph = "−",
}: VanTypedQtyStepperProps) {
  const [draft, setDraft] = useState("");
  // Seed the draft in the same render that opens the input, so the
  // value is already there when focus+select runs on mount.
  const [prevEditing, setPrevEditing] = useState(editing);
  if (editing !== prevEditing) {
    setPrevEditing(editing);
    if (editing) setDraft(String(qty));
  }
  const inputRef = useRef<HTMLInputElement | null>(null);
  const settledRef = useRef(false);

  useLayoutEffect(() => {
    if (!editing) return;
    settledRef.current = false;
    // Focus + select as the input mounts so the first keystroke
    // overwrites the whole qty instead of appending to it.
    inputRef.current?.focus();
    inputRef.current?.select();
    // qty is read once when editing opens; a cart change mid-edit
    // must not reset what the rep is typing.
  }, [editing]);

  const settle = (commit: boolean) => {
    if (settledRef.current) return;
    settledRef.current = true;
    if (commit) {
      const resolved = resolveTypedQty(draft, capInSaleUnit);
      if (resolved != null && resolved !== qty) onCommitQty(resolved);
    }
    onEditingChange(false);
  };

  const buttonStyle = (filled: boolean): React.CSSProperties => ({
    width: `${buttonWidth}px`,
    height: `${buttonHeight}px`,
    minHeight: `${buttonHeight}px`,
    maxHeight: `${buttonHeight}px`,
    padding: 0,
    backgroundColor: filled
      ? plusDisabled
        ? "#f1f5f9"
        : "#170e5e"
      : "#ffffff",
    border: filled ? "none" : "1px solid #cbd5e1",
    borderRadius: "5px",
    fontWeight: 800,
    cursor: filled && plusDisabled ? "not-allowed" : "pointer",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    boxSizing: "border-box",
  });

  return (
    <div
      dir="rtl"
      style={{
        display: "flex",
        alignItems: "center",
        gap: "4px",
        flexShrink: 0,
      }}
    >
      <button
        type="button"
        onClick={onPlus}
        disabled={plusDisabled}
        style={buttonStyle(true)}
        title={plusTitle}
      >
        <span
          style={{
            fontSize: "14px",
            fontWeight: 800,
            lineHeight: 1,
            color: plusDisabled ? "#94a3b8" : "#ffffff",
          }}
        >
          +
        </span>
      </button>
      {editing ? (
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          aria-label="الكمية"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => settle(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              settle(true);
            } else if (e.key === "Escape") {
              e.preventDefault();
              settle(false);
            }
          }}
          onClick={(e) => e.stopPropagation()}
          style={{
            width: "52px",
            height: `${buttonHeight}px`,
            padding: "1px 4px",
            fontSize: `${fontSize + 2}px`,
            fontWeight: 800,
            textAlign: "center",
            color: "#170e5e",
            border: "1.5px solid #170e5e",
            borderRadius: "5px",
            backgroundColor: "#ffffff",
            boxSizing: "border-box",
          }}
        />
      ) : (
        <span
          style={{
            fontWeight: 800,
            fontSize: `${fontSize}px`,
            minWidth: "20px",
            textAlign: "center",
            color: "#170e5e",
            lineHeight: 1,
          }}
        >
          {qty}
        </span>
      )}
      <button
        type="button"
        onClick={onMinus}
        style={buttonStyle(false)}
        title={minusTitle}
      >
        <span
          style={{
            fontSize: "14px",
            fontWeight: 800,
            lineHeight: 1,
            color: "#0f172a",
          }}
        >
          {minusGlyph}
        </span>
      </button>
    </div>
  );
}

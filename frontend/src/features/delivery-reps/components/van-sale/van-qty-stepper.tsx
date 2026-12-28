import { useLayoutEffect, useRef, useState } from "react";
import { DecimalTextInput, parseDecimalInput } from "@/shared/ui/decimal-input";

/*
 * INV-VAN-TYPED-QTY (2026-12-28, client request): the one shared
 * van cart quantity stepper. + adds one (right, RTL standard),
 * - decrements (left). One tap on the qty — or anywhere on the
 * selected picker row, which drives `editing` from the parent —
 * swaps the qty for a numeric-keyboard input with the current
 * value already selected, so typing overwrites it without
 * deleting first. Blur / Enter saves through onSetQty (the cart
 * logic caps at vehicle stock and reprices); Escape or an
 * invalid draft (comma) cancels and the cart qty stays.
 */
export interface VanQtyStepperProps {
  qty: number;
  maxQty?: number;
  onSetQty: (qty: number) => void;
  onIncrement: () => void;
  onDecrement: () => void;
  ariaLabel: string;
  incrementTitle?: string;
  decrementTitle?: string;
  incrementDisabled?: boolean;
  /** Controlled editing (picker row tap); omit for tap-qty-only. */
  editing?: boolean;
  onEditingChange?: (editing: boolean) => void;
}

const btnStyle = (disabled?: boolean): React.CSSProperties => ({
  width: "28px",
  height: "28px",
  minHeight: "28px",
  maxHeight: "28px",
  padding: 0,
  borderRadius: "6px",
  fontWeight: 800,
  fontSize: "15px",
  lineHeight: 1,
  cursor: disabled ? "not-allowed" : "pointer",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  boxSizing: "border-box",
  flexShrink: 0,
});

export function VanQtyStepper({
  qty,
  maxQty,
  onSetQty,
  onIncrement,
  onDecrement,
  ariaLabel,
  incrementTitle = "زيادة الكمية",
  decrementTitle = "إنقاص الكمية",
  incrementDisabled,
  editing: editingProp,
  onEditingChange,
}: VanQtyStepperProps) {
  const [editingState, setEditingState] = useState(false);
  const editing = editingProp ?? editingState;
  const [draft, setDraft] = useState(String(qty));
  const inputRef = useRef<HTMLInputElement | null>(null);
  const committedRef = useRef(false);

  const setEditing = (next: boolean) => {
    if (editingProp === undefined) setEditingState(next);
    onEditingChange?.(next);
  };

  useLayoutEffect(() => {
    if (editing) {
      committedRef.current = false;
      setDraft(String(qty));
      // Focus + select-all so the first keystroke overwrites.
      inputRef.current?.focus();
      inputRef.current?.select();
    }
    // qty is read once when editing opens; re-running on qty
    // change would reset the draft mid-typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const commit = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    const parsed = parseDecimalInput(draft);
    setEditing(false);
    if (parsed.ok && parsed.value != null && parsed.value !== qty) {
      onSetQty(parsed.value);
    }
  };

  const cancel = () => {
    committedRef.current = true;
    setEditing(false);
  };

  return (
    <div
      dir="rtl"
      style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "2px", flexShrink: 0 }}
      onClick={(e) => e.stopPropagation()}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
        <button
          type="button"
          aria-label={incrementTitle}
          title={incrementTitle}
          disabled={incrementDisabled}
          onClick={(e) => {
            e.stopPropagation();
            onIncrement();
          }}
          style={{
            ...btnStyle(incrementDisabled),
            backgroundColor: incrementDisabled ? "#f1f5f9" : "#170e5e",
            color: incrementDisabled ? "#94a3b8" : "#ffffff",
            border: "none",
          }}
        >
          +
        </button>
        {editing ? (
          <DecimalTextInput
            ref={inputRef}
            aria-label={ariaLabel}
            value={draft}
            onValueChange={setDraft}
            min={0}
            max={maxQty}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commit();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancel();
              }
            }}
            errorStyle={{ maxWidth: "150px", textAlign: "center" }}
            style={{
              width: "58px",
              height: "28px",
              padding: "1px 4px",
              // 16px stops iOS Safari auto-zoom on focus.
              fontSize: "16px",
              fontWeight: 800,
              textAlign: "center",
              color: "#170e5e",
              border: "2px solid #170e5e",
              borderRadius: "6px",
              backgroundColor: "#ffffff",
              boxSizing: "border-box",
            }}
          />
        ) : (
          <button
            type="button"
            aria-label={ariaLabel}
            title="اضغط لكتابة الكمية"
            onClick={(e) => {
              e.stopPropagation();
              setEditing(true);
            }}
            style={{
              minWidth: "36px",
              height: "28px",
              padding: "0 4px",
              backgroundColor: "#ffffff",
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              fontWeight: 800,
              fontSize: "13px",
              color: "#170e5e",
              lineHeight: 1,
              cursor: "text",
              boxSizing: "border-box",
            }}
          >
            {qty}
          </button>
        )}
        <button
          type="button"
          aria-label={decrementTitle}
          title={decrementTitle}
          onClick={(e) => {
            e.stopPropagation();
            onDecrement();
          }}
          style={{
            ...btnStyle(false),
            backgroundColor: "#ffffff",
            color: "#0f172a",
            border: "1px solid #cbd5e1",
          }}
        >
          −
        </button>
      </div>
    </div>
  );
}

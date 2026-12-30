import { useEffect, useRef, useState } from "react";
import { DecimalTextInput, parseDecimalInput } from "@/shared/ui/decimal-input";

/*
 * INV-VAN-TYPED-QTY (2026-12-28, client request): the one shared
 * van cart quantity stepper. + adds one (right, RTL standard),
 * - decrements (left). One tap on the qty — or anywhere on the
 * selected picker row, which focuses this input from its own tap
 * handler via focusVanQtyInputInRow — opens the numeric keyboard
 * with the current value already selected, so typing overwrites
 * it without deleting first. Blur / Enter saves through onSetQty
 * (the cart logic caps at vehicle stock and reprices); Escape or
 * an invalid draft (comma) cancels and the cart qty stays.
 *
 * iPhone fix (2026-12-28, device-proven): the qty is a real input
 * that is ALWAYS in the DOM, never a button swapped for a freshly
 * mounted input focused from an effect. iOS Safari only opens the
 * keyboard when focus lands inside the user gesture on an element
 * that already exists; the button-swap version opened nothing on
 * Mahmoud's iPhone while jsdom tests stayed green. Same always-
 * input shape as the pre-sales CompactStepper.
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

/**
 * Row-tap door for the picker/inventory rows: focus the row's qty
 * input synchronously inside the row's own tap handler — the iOS
 * condition for the keyboard to open — and select the qty so the
 * first keystroke overwrites it.
 */
export function focusVanQtyInputInRow(row: HTMLElement | null) {
  const input = row?.querySelector<HTMLInputElement>(
    'input[data-van-qty-input="true"]',
  );
  if (!input) return;
  input.focus();
  // select() on a blurred input refocuses it on mobile browsers;
  // only select when focus actually landed (INV-VAN-QTY-FOCUS-NO-LOOP).
  if (document.activeElement === input) input.select();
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
  const editingRef = useRef(editing);
  editingRef.current = editing;

  const setEditing = (next: boolean) => {
    if (editingProp === undefined) setEditingState(next);
    onEditingChange?.(next);
  };

  // Outside typing, the box mirrors the cart qty (+ / - / cap).
  useEffect(() => {
    if (!editingRef.current) setDraft(String(qty));
  }, [qty]);

  const commit = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    const parsed = parseDecimalInput(draft);
    setEditing(false);
    if (parsed.ok && parsed.value != null && parsed.value !== qty) {
      onSetQty(parsed.value);
    } else {
      // Invalid/empty/unchanged: back to the cart qty.
      setDraft(String(qty));
    }
  };

  const cancel = () => {
    committedRef.current = true;
    setDraft(String(qty));
    setEditing(false);
    inputRef.current?.blur();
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
        <DecimalTextInput
          ref={inputRef}
          className="van-qty-input"
          data-van-qty-input="true"
          aria-label={ariaLabel}
          title="اضغط لكتابة الكمية"
          value={draft}
          onValueChange={setDraft}
          min={0}
          max={maxQty}
          onFocus={(e) => {
            committedRef.current = false;
            setDraft(String(qty));
            setEditing(true);
            if (document.activeElement === e.currentTarget) {
              e.currentTarget.select();
            }
          }}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
              inputRef.current?.blur();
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
            borderWidth: editing ? "2px" : "1px",
            borderStyle: "solid",
            borderColor: editing ? "#170e5e" : "#cbd5e1",
            borderRadius: "6px",
            backgroundColor: "#ffffff",
            boxSizing: "border-box",
          }}
        />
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

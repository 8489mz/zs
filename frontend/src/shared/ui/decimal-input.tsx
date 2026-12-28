import {
  forwardRef,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type InputHTMLAttributes,
} from "react";
import { normalizeArabicDigits } from "@/shared/utils/arabic-digits";

export const DECIMAL_INPUT_ERROR =
  "اكتب الرقم بأرقام ونقطة عشرية فقط، من غير فاصلة أو علامة سالب. مثال: 1250.50";

export type DecimalParseResult =
  | { ok: true; value: number | null }
  | { ok: false; value: null; error: string };

/**
 * Strict decimal parser for money/quantity drafts. A comma is never guessed
 * as either a thousands separator or a decimal separator: "1,250" is invalid
 * instead of silently becoming 1 (parseFloat) or 0 (Number(...) || 0).
 * Arabic-Indic digits and the Arabic decimal separator are converted first.
 */
export function parseDecimalInput(raw: string): DecimalParseResult {
  const text = normalizeArabicDigits(raw).trim();
  if (text === "") return { ok: true, value: null };
  if (!/^\d+(?:\.\d*)?$|^\.\d+$/.test(text)) {
    return { ok: false, value: null, error: DECIMAL_INPUT_ERROR };
  }
  const value = Number(text);
  if (!Number.isFinite(value)) {
    return { ok: false, value: null, error: DECIMAL_INPUT_ERROR };
  }
  return { ok: true, value };
}

export function isValidDecimalDraft(raw: string, allowDecimal = true): boolean {
  const text = normalizeArabicDigits(raw).trim();
  if (text === "") return true;
  return allowDecimal
    ? /^\d+(?:\.\d*)?$|^\.\d+$/.test(text)
    : /^\d+$/.test(text);
}

type BaseProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "type" | "value" | "onChange" | "inputMode"
> & {
  allowDecimal?: boolean;
  errorStyle?: CSSProperties;
  wrapperStyle?: CSSProperties;
  showErrorMessage?: boolean;
};

function useInvalidDraft() {
  const [error, setError] = useState<string | null>(null);
  return { error, setError };
}

function InvalidMessage({
  error,
  style,
}: {
  error: string | null;
  style?: CSSProperties;
}) {
  if (!error) return null;
  return (
    <span
      role="alert"
      style={{
        display: "block",
        color: "#b91c1c",
        fontSize: "11px",
        fontWeight: 700,
        lineHeight: 1.4,
        marginTop: "3px",
        ...style,
      }}
    >
      {error}
    </span>
  );
}

export type DecimalTextInputProps = BaseProps & {
  value: string;
  onValueChange: (value: string) => void;
};

/**
 * String-state decimal input. The draft is preserved exactly while typing
 * (including a trailing dot), Arabic digits are converted, and an invalid
 * character/comma is refused with a visible message instead of reaching a
 * lossy parse at confirm time.
 */
export const DecimalTextInput = forwardRef<
  HTMLInputElement,
  DecimalTextInputProps
>(function DecimalTextInput(
  {
    value,
    onValueChange,
    allowDecimal = true,
    showErrorMessage = true,
    errorStyle,
    wrapperStyle,
    style,
    onFocus,
    ...props
  },
  ref,
) {
  const { error, setError } = useInvalidDraft();
  return (
    <span style={{ display: "contents", ...wrapperStyle }}>
      <input
        {...props}
        ref={ref}
        type="text"
        inputMode={allowDecimal ? "decimal" : "numeric"}
        value={value}
        aria-invalid={error ? true : undefined}
        title={error ?? props.title}
        onFocus={(e) => {
          setError(null);
          onFocus?.(e);
        }}
        onChange={(e) => {
          const next = normalizeArabicDigits(e.target.value);
          if (!isValidDecimalDraft(next, allowDecimal)) {
            setError(DECIMAL_INPUT_ERROR);
            return;
          }
          setError(null);
          onValueChange(next);
        }}
        style={
          error
            ? { ...style, borderColor: "#dc2626", outlineColor: "#dc2626" }
            : style
        }
      />
      {showErrorMessage && <InvalidMessage error={error} style={errorStyle} />}
    </span>
  );
});

export type DecimalInputProps = BaseProps & {
  value: number;
  onValueChange: (value: number) => void;
  /** Show an empty field instead of 0 (discount boxes). */
  emptyWhenZero?: boolean;
};

/**
 * Number-state decimal input. Keeping the typed draft locally is the fix for
 * "2.5" becoming 25: rendering Number("2.") back as 2 used to erase the dot
 * before the next keystroke. External changes (preset chips, reset, clamp)
 * still sync in when they differ from the last value this input emitted.
 */
export const DecimalInput = forwardRef<HTMLInputElement, DecimalInputProps>(
  function DecimalInput(
    {
      value,
      onValueChange,
      allowDecimal = true,
      emptyWhenZero = false,
      showErrorMessage = true,
      errorStyle,
      wrapperStyle,
      style,
      onFocus,
      onBlur,
      ...props
    },
    ref,
  ) {
    const format = (v: number) =>
      !Number.isFinite(v) || (emptyWhenZero && v === 0) ? "" : String(v);
    const [draft, setDraft] = useState(() => format(value));
    const lastEmitted = useRef(value);
    const focused = useRef(false);
    const { error, setError } = useInvalidDraft();

    useEffect(() => {
      if (value !== lastEmitted.current) {
        lastEmitted.current = value;
        setDraft(format(value));
        setError(null);
      } else if (!focused.current) {
        setDraft(format(value));
      }
      // format is derived from props; value is the sync trigger.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [value, emptyWhenZero]);

    return (
      <span style={{ display: "contents", ...wrapperStyle }}>
        <input
          {...props}
          ref={ref}
          type="text"
          inputMode={allowDecimal ? "decimal" : "numeric"}
          value={draft}
          aria-invalid={error ? true : undefined}
          title={error ?? props.title}
          onFocus={(e) => {
            focused.current = true;
            setError(null);
            onFocus?.(e);
          }}
          onBlur={(e) => {
            focused.current = false;
            setDraft(format(value));
            onBlur?.(e);
          }}
          onChange={(e) => {
            const next = normalizeArabicDigits(e.target.value);
            if (!isValidDecimalDraft(next, allowDecimal)) {
              setError(DECIMAL_INPUT_ERROR);
              return;
            }
            setError(null);
            setDraft(next);
            const parsed = parseDecimalInput(next);
            const emitted = parsed.ok && parsed.value != null ? parsed.value : 0;
            lastEmitted.current = emitted;
            onValueChange(emitted);
          }}
          style={
            error
              ? { ...style, borderColor: "#dc2626", outlineColor: "#dc2626" }
              : style
          }
        />
        {showErrorMessage && <InvalidMessage error={error} style={errorStyle} />}
      </span>
    );
  },
);

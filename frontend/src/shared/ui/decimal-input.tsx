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
 * Convert Arabic-Indic digits and the Arabic decimal separator, but preserve
 * every comma form ( , ، ٬ ) so it can be shown back as invalid instead of
 * being silently stripped/guessed.
 */
export function normalizeDecimalDraft(raw: string): string {
  return normalizeArabicDigits(raw, { preserveThousandsSeparator: true });
}

/**
 * Strict decimal parser for money/quantity drafts. A comma is never guessed
 * as either a thousands separator or a decimal separator: "1,250" is invalid
 * instead of silently becoming 1 (parseFloat) or 0 (Number(...) || 0).
 * ".5" is 0.5. A lone "." is an intermediate typing state, value null.
 */
export function parseDecimalInput(raw: string): DecimalParseResult {
  const text = normalizeDecimalDraft(raw).trim();
  if (text === "" || text === ".") return { ok: true, value: null };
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
  const text = normalizeDecimalDraft(raw).trim();
  if (text === "") return true;
  return allowDecimal
    ? /^\d+(?:\.\d*)?$|^\.\d*$/.test(text)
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
  /** Fires when validity flips, so the parent can block confirm. */
  onValidityChange?: (valid: boolean) => void;
};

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
 * String-state decimal input. The typed draft is retained exactly as typed
 * (including an invalid comma) with a visible error; the raw draft reaches
 * the parent so its strict parse blocks confirm instead of guessing.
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
    onValidityChange,
    ...props
  },
  ref,
) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const lastEmitted = useRef(value);
  const focused = useRef(false);

  useEffect(() => {
    onValidityChange?.(!error);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error]);

  useEffect(() => {
    if (value !== lastEmitted.current && !(focused.current && error)) {
      lastEmitted.current = value;
      setDraft(value);
      setError(
        isValidDecimalDraft(value, allowDecimal) ? null : DECIMAL_INPUT_ERROR,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, allowDecimal]);

  return (
    <span style={{ display: "contents", ...wrapperStyle }}>
      <input
        {...props}
        ref={ref}
        type="text"
        data-decimal-input="true"
        inputMode={allowDecimal ? "decimal" : "numeric"}
        value={draft}
        aria-invalid={error ? true : undefined}
        title={error ?? props.title}
        onFocus={(e) => {
          focused.current = true;
          props.onFocus?.(e);
        }}
        onBlur={(e) => {
          focused.current = false;
          props.onBlur?.(e);
        }}
        onChange={(e) => {
          const next = normalizeDecimalDraft(e.target.value);
          setDraft(next);
          setError(
            isValidDecimalDraft(next, allowDecimal)
              ? null
              : DECIMAL_INPUT_ERROR,
          );
          lastEmitted.current = next;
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
 * before the next keystroke. An invalid draft (comma) is retained visible
 * with an error and emits NaN, so totals/confirm cannot silently reuse the
 * previous value. External preset/reset/clamp changes sync in when they
 * differ from the last emitted value and the field is not holding an
 * invalid draft under focus.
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
      onValidityChange,
      ...props
    },
    ref,
  ) {
    const format = (v: number) =>
      !Number.isFinite(v) || (emptyWhenZero && v === 0) ? "" : String(v);
    const [draft, setDraft] = useState(() => format(value));
    const [error, setError] = useState<string | null>(null);
    const lastEmitted = useRef(value);
    const focused = useRef(false);

    useEffect(() => {
      onValidityChange?.(!error);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [error]);

    useEffect(() => {
      if (!Object.is(value, lastEmitted.current)) {
        if (focused.current && error) return;
        lastEmitted.current = value;
        setDraft(format(value));
        setError(null);
      } else if (!focused.current && !error) {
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
          data-decimal-input="true"
          inputMode={allowDecimal ? "decimal" : "numeric"}
          value={draft}
          aria-invalid={error ? true : undefined}
          title={error ?? props.title}
          onFocus={(e) => {
            focused.current = true;
            props.onFocus?.(e);
          }}
          onBlur={(e) => {
            focused.current = false;
            if (!error) setDraft(format(value));
            props.onBlur?.(e);
          }}
          onChange={(e) => {
            const next = normalizeDecimalDraft(e.target.value);
            setDraft(next);
            if (!isValidDecimalDraft(next, allowDecimal)) {
              setError(DECIMAL_INPUT_ERROR);
              lastEmitted.current = NaN;
              onValueChange(NaN);
              return;
            }
            setError(null);
            const parsed = parseDecimalInput(next);
            const emitted =
              parsed.ok && parsed.value != null ? parsed.value : 0;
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

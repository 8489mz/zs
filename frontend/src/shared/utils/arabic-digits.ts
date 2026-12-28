/**
 * Arabic-Indic digits in numeric inputs (قاعدة عامة لكل خانات الأرقام).
 *
 * A phone keyboard in Arabic types ٠١٢٣٤٥٦٧٨٩; an <input type="number">
 * silently refuses those characters, so a rep tapping a collection amount
 * sees nothing happen. One global door converts Arabic-Indic (and extended
 * ۰-۹) digits, the Arabic decimal separator ٫ and thousands separator ٬ to
 * western form as they are typed or pasted into ANY numeric input
 * (type=number/tel or inputMode numeric/decimal/tel), so no screen needs
 * its own conversion. Plain text inputs are untouched.
 */

const ARABIC_DIGITS = /[٠-٩۰-۹٫٬]/g;

export function normalizeArabicDigits(
  value: string,
  options?: { preserveThousandsSeparator?: boolean },
): string {
  return value.replace(ARABIC_DIGITS, (ch) => {
    if (ch === "٫") return ".";
    if (ch === "٬") return options?.preserveThousandsSeparator ? ch : "";
    const code = ch.charCodeAt(0);
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}

function hasArabicDigits(value: string): boolean {
  return /[٠-٩۰-۹٫٬]/.test(value);
}

function isNumericInput(el: EventTarget | null): el is HTMLInputElement {
  if (!(el instanceof HTMLInputElement) || el.readOnly || el.disabled)
    return false;
  if (el.type === "number" || el.type === "tel") return true;
  return (
    el.inputMode === "numeric" ||
    el.inputMode === "decimal" ||
    el.inputMode === "tel"
  );
}

function setValue(input: HTMLInputElement, value: string, caret: number): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  try {
    input.setSelectionRange(caret, caret);
  } catch {
    /* type=number may not expose selection in every browser */
  }
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function insertConverted(input: HTMLInputElement, raw: string): void {
  const text = normalizeArabicDigits(raw, {
    preserveThousandsSeparator: input.dataset.decimalInput === "true",
  });
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  const next = input.value.slice(0, start) + text + input.value.slice(end);
  setValue(input, next, start + text.length);
}

let initialized = false;

export function initArabicDigitInputs(): void {
  if (initialized || typeof document === "undefined") return;
  initialized = true;

  document.addEventListener(
    "beforeinput",
    (event) => {
      const e = event as InputEvent;
      if (!e.data || !hasArabicDigits(e.data) || !isNumericInput(e.target))
        return;
      e.preventDefault();
      insertConverted(e.target, e.data);
    },
    true,
  );

  document.addEventListener(
    "paste",
    (event) => {
      const e = event as ClipboardEvent;
      const text = e.clipboardData?.getData("text") ?? "";
      if (!text || !hasArabicDigits(text) || !isNumericInput(e.target)) return;
      e.preventDefault();
      insertConverted(e.target, text);
    },
    true,
  );

  // Fallback for keyboards/browsers that insert without a usable
  // beforeinput (some Android IMEs): convert in place, caret preserved.
  document.addEventListener(
    "input",
    (event) => {
      const input = event.target;
      if (!isNumericInput(input) || !hasArabicDigits(input.value)) return;
      const caret = input.selectionStart ?? input.value.length;
      setValue(
        input,
        normalizeArabicDigits(input.value, {
          preserveThousandsSeparator: input.dataset.decimalInput === "true",
        }),
        caret,
      );
    },
    true,
  );
}

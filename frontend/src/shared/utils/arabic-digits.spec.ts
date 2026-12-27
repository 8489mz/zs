import { describe, expect, it, beforeEach } from "vitest";
import { initArabicDigitInputs, normalizeArabicDigits } from "./arabic-digits";

describe("normalizeArabicDigits", () => {
  it("converts Arabic-Indic and extended digits to western", () => {
    expect(normalizeArabicDigits("٥٠٠")).toBe("500");
    expect(normalizeArabicDigits("۵۰۰")).toBe("500");
    expect(normalizeArabicDigits("١٢٫٥")).toBe("12.5");
    expect(normalizeArabicDigits("١٬٢٥٠")).toBe("1250");
    expect(normalizeArabicDigits("12,5")).toBe("12,5");
  });
});

describe("initArabicDigitInputs", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    initArabicDigitInputs();
  });

  it("typing Arabic digits into a number input inserts western digits", () => {
    const input = document.createElement("input");
    input.type = "number";
    document.body.appendChild(input);
    input.focus();
    const ev = new InputEvent("beforeinput", {
      data: "٥",
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(ev);
    expect(input.value).toBe("5");
  });

  it("pasting Arabic digits into a decimal input converts them", () => {
    const input = document.createElement("input");
    input.inputMode = "decimal";
    document.body.appendChild(input);
    input.focus();
    const ev = new Event("paste", {
      bubbles: true,
      cancelable: true,
    }) as ClipboardEvent;
    Object.defineProperty(ev, "clipboardData", {
      value: { getData: () => "١٢٥٠٫٧٥" },
    });
    input.dispatchEvent(ev);
    expect(input.value).toBe("1250.75");
  });

  it("leaves plain text inputs untouched", () => {
    const input = document.createElement("input");
    input.type = "text";
    document.body.appendChild(input);
    input.focus();
    const ev = new InputEvent("beforeinput", {
      data: "٥",
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
  });
});

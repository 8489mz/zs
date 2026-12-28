import { describe, expect, it, beforeEach } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { initArabicDigitInputs, normalizeArabicDigits } from "./arabic-digits";

describe("normalizeArabicDigits", () => {
  it("converts Arabic-Indic and extended digits to western", () => {
    expect(normalizeArabicDigits("٥٠٠")).toBe("500");
    expect(normalizeArabicDigits("۵۰۰")).toBe("500");
    expect(normalizeArabicDigits("١٢٫٥")).toBe("12.5");
    expect(normalizeArabicDigits("١٬٢٥٠")).toBe("1250");
    expect(normalizeArabicDigits("12,5")).toBe("12,5");
    expect(normalizeArabicDigits("١٬٢٥٠", { preserveThousandsSeparator: true })).toBe("1٬250");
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

  it("typing Arabic digits into a text+decimal input inserts western digits (iOS path)", () => {
    const input = document.createElement("input");
    input.type = "text";
    input.inputMode = "decimal";
    document.body.appendChild(input);
    input.focus();
    input.dispatchEvent(new InputEvent("beforeinput", { data: "٥٠٠", bubbles: true, cancelable: true }));
    expect(input.value).toBe("500");
  });

  it("census: no van numeric input is type=number (iOS refuses Arabic digits before conversion)", () => {
    const root = join(process.cwd(), "src/features/delivery-reps");
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".tsx") && !e.name.includes(".spec.") ? [join(dir, e.name)] : []);
    for (const file of walk(root)) {
      expect(readFileSync(file, "utf8"), file).not.toContain('type="number"');
    }
    const collection = readFileSync(join(root, "components/van-collection/collection-active-box.tsx"), "utf8");
    expect(collection).toContain('<DecimalTextInput');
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

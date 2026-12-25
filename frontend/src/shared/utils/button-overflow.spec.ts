import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buttonOverflowReason,
  findOverflowingButtons,
} from "./button-overflow";

// INV-MOBILE-BUTTON-OVERFLOW-DETECTOR (2026-12-25, owner device test):
// the van receipt Bluetooth button label spilled outside its box on the
// Sunmi handheld. The owner asked whether code can find every broken button
// instead of him photographing each one. Yes: this spec pins the detector
// logic and the mobile wrap rule; tests/e2e/mobile-button-overflow.spec.ts
// runs the same detector in a real browser over live pages at phone widths.

describe("buttonOverflowReason", () => {
  const fits = {
    scrollWidth: 100,
    clientWidth: 100,
    scrollHeight: 36,
    clientHeight: 36,
  };

  it("a fitting label is not overflow", () => {
    expect(buttonOverflowReason(fits)).toBeNull();
    expect(buttonOverflowReason({ ...fits, scrollWidth: 101 })).toBeNull(); // 1px rounding
  });

  it("label wider than the box is horizontal overflow (the photographed defect)", () => {
    expect(buttonOverflowReason({ ...fits, scrollWidth: 150 })).toBe(
      "horizontal",
    );
  });

  it("wrapped label clipped by a fixed height is vertical overflow", () => {
    expect(buttonOverflowReason({ ...fits, scrollHeight: 54 })).toBe(
      "vertical",
    );
  });

  it("child text spilling past the box edge is content-spill even when scroll size matches", () => {
    expect(buttonOverflowReason({ ...fits, contentOverflowX: 18 })).toBe(
      "content-spill",
    );
    expect(buttonOverflowReason({ ...fits, contentOverflowY: 9 })).toBe(
      "content-spill",
    );
  });
});

describe("findOverflowingButtons census", () => {
  function button(
    label: string,
    scrollWidth: number,
    clientWidth: number,
  ): HTMLButtonElement {
    const el = document.createElement("button");
    el.textContent = label;
    Object.defineProperty(el, "scrollWidth", { value: scrollWidth });
    Object.defineProperty(el, "clientWidth", { value: clientWidth });
    Object.defineProperty(el, "scrollHeight", { value: 36 });
    Object.defineProperty(el, "clientHeight", { value: 36 });
    el.getBoundingClientRect = () =>
      ({
        width: clientWidth,
        height: 36,
        left: 0,
        right: clientWidth,
        top: 0,
        bottom: 36,
      }) as DOMRect;
    return el;
  }

  it("reports only the broken buttons, with their labels", () => {
    const root = document.createElement("div");
    root.append(
      button("طباعة بلوتوث", 90, 100),
      button("بلوتوث ESC/POS (80mm)", 150, 100),
    );
    const found = findOverflowingButtons(root);
    expect(found).toHaveLength(1);
    expect(found[0].label).toBe("بلوتوث ESC/POS (80mm)");
    expect(found[0].reason).toBe("horizontal");
  });
});

describe("mobile button wrap rule (root fix)", () => {
  const css = readFileSync(
    join(process.cwd(), "src/styles/partials/global-responsive-foundation.css"),
    "utf8",
  );

  it("phone buttons wrap inside the box, overriding inline nowrap", () => {
    expect(css).toContain("INV-MOBILE-BUTTON-OVERFLOW-DETECTOR");
    expect(css).toContain("white-space: normal !important");
    expect(css).toContain("overflow-wrap: break-word");
  });

  it("a wrapped label can grow the box instead of clipping vertically (both span and direct-text buttons)", () => {
    expect(css).toContain(":has(> span)");
    expect(css).toContain(":has(> svg:only-child)");
    expect(css).toContain("height: auto !important");
    expect(css).toContain(") :where(span)");
  });

  it("desktop is untouched: the wrap rule lives inside the phone media query", () => {
    const mediaIndex = css.indexOf("@media (max-width: 820px)");
    const ruleIndex = css.indexOf("white-space: normal !important");
    expect(mediaIndex).toBeGreaterThan(-1);
    expect(ruleIndex).toBeGreaterThan(mediaIndex);
  });
});

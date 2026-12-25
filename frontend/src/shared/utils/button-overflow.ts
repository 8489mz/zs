// INV-MOBILE-BUTTON-OVERFLOW-DETECTOR (2026-12-25, owner device test):
// a button whose label spills outside its box on a phone is a defect the
// owner should never have to photograph. This detector measures real layout
// (scroll size vs client size, and child text rects vs the button rect) so
// the Playwright mobile sweep can census every visible button on a page and
// fail on any overflow. Pure measurement helpers are unit-tested; jsdom has
// no layout, so the live census runs in a real browser (tests/e2e).

export interface ButtonMeasurements {
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  /** Widest child-content edge relative to the button's own box, in px. */
  contentOverflowX?: number;
  contentOverflowY?: number;
}

export interface ButtonOverflow extends ButtonMeasurements {
  label: string;
  reason: "horizontal" | "vertical" | "content-spill";
}

/** 1px tolerance for sub-pixel rounding in real browsers. */
export const BUTTON_OVERFLOW_TOLERANCE_PX = 1;

export function buttonOverflowReason(
  m: ButtonMeasurements,
): ButtonOverflow["reason"] | null {
  if (m.scrollWidth > m.clientWidth + BUTTON_OVERFLOW_TOLERANCE_PX)
    return "horizontal";
  if (m.scrollHeight > m.clientHeight + BUTTON_OVERFLOW_TOLERANCE_PX)
    return "vertical";
  if (
    (m.contentOverflowX ?? 0) > BUTTON_OVERFLOW_TOLERANCE_PX ||
    (m.contentOverflowY ?? 0) > BUTTON_OVERFLOW_TOLERANCE_PX
  ) {
    return "content-spill";
  }
  return null;
}

/**
 * Census every visible button under `root` and return the ones whose label
 * does not fit inside the button box. Runs in a real browser layout.
 * Deliberately self-contained (no module-scope references) so Playwright can
 * serialize it into page.evaluate for the live mobile sweep.
 */
export function findOverflowingButtons(
  root: ParentNode = document,
): ButtonOverflow[] {
  const tolerance = 1;
  const buttons = Array.from(
    root.querySelectorAll<HTMLElement>('button, .btn, [role="button"]'),
  );
  const overflowing: ButtonOverflow[] = [];
  for (const button of buttons) {
    const box = button.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    const style = button.ownerDocument.defaultView?.getComputedStyle(button);
    if (style?.display === "none" || style?.visibility === "hidden") continue;
    let contentOverflowX = 0;
    let contentOverflowY = 0;
    for (const child of Array.from(button.querySelectorAll<HTMLElement>("*"))) {
      const rect = child.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      contentOverflowX = Math.max(
        contentOverflowX,
        box.left - rect.left,
        rect.right - box.right,
      );
      contentOverflowY = Math.max(
        contentOverflowY,
        box.top - rect.top,
        rect.bottom - box.bottom,
      );
    }
    const measurements: ButtonMeasurements = {
      scrollWidth: button.scrollWidth,
      clientWidth: button.clientWidth,
      scrollHeight: button.scrollHeight,
      clientHeight: button.clientHeight,
      contentOverflowX: Math.round(contentOverflowX),
      contentOverflowY: Math.round(contentOverflowY),
    };
    const reason: ButtonOverflow["reason"] | null =
      measurements.scrollWidth > measurements.clientWidth + tolerance
        ? "horizontal"
        : measurements.scrollHeight > measurements.clientHeight + tolerance
          ? "vertical"
          : (measurements.contentOverflowX ?? 0) > tolerance ||
              (measurements.contentOverflowY ?? 0) > tolerance
            ? "content-spill"
            : null;
    if (reason) {
      overflowing.push({
        ...measurements,
        label: (button.textContent ?? "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 80),
        reason,
      });
    }
  }
  return overflowing;
}

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { findOverflowingButtons } from "../../src/shared/utils/button-overflow";

// INV-MOBILE-BUTTON-OVERFLOW-DETECTOR (2026-12-25, owner device test):
// census every visible button at phone widths in a real browser and fail on
// any label spilling outside its box, so broken buttons are found by code
// instead of the owner photographing them one by one.
//
// Live sweep usage (against a running app):
//   BUTTON_SWEEP_BASE_URL=http://localhost:5173 \
//   BUTTON_SWEEP_ROUTES=/van-sales,/inventory/van-sales,/dashboard \
//   E2E_USERNAME=... E2E_PASSWORD=... \
//   npx playwright test tests/e2e/mobile-button-overflow.spec.ts
// Without BUTTON_SWEEP_BASE_URL only the detector self-test runs.

const PHONE_WIDTHS = [360, 390];

test.describe("mobile button overflow detector", () => {
  test("detector finds a spilling label and clears a fitting one (real layout)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await page.setContent(`
      <div dir="rtl" style="display:flex;gap:6px;width:340px">
        <button style="flex:1;min-width:0;height:36px;white-space:nowrap;font-size:11.5px">واتساب</button>
        <button style="flex:1;min-width:0;height:36px;white-space:nowrap;font-size:11.5px">بلوتوث ESC/POS (80mm)</button>
        <button style="flex:1;min-width:0;height:36px;white-space:nowrap;font-size:11.5px">إغلاق</button>
      </div>`);
    const broken = await page.evaluate(findOverflowingButtons);
    expect(broken.map((b) => b.label)).toContain("بلوتوث ESC/POS (80mm)");
    expect(broken.map((b) => b.label)).not.toContain("واتساب");
  });

  test("mobile wrap rule fixes an inline-nowrap long label in real layout", async ({
    page,
  }) => {
    const css = readFileSync(
      join(
        process.cwd(),
        "src/styles/partials/global-responsive-foundation.css",
      ),
      "utf8",
    );
    await page.setViewportSize({ width: 360, height: 740 });
    await page.setContent(`
      <style>${css}</style>
      <div dir="rtl" style="display:flex;gap:6px;width:340px">
        <button style="flex:1;min-width:0;height:36px;white-space:nowrap;font-size:11.5px"><span>واتساب</span></button>
        <button style="flex:1;min-width:0;height:36px;white-space:nowrap;font-size:11.5px"><span style="white-space:nowrap">إلغاء الطلب المعلق وتعديل الأصناف</span></button>
        <button style="flex:1;min-width:0;height:36px;white-space:nowrap;font-size:11.5px">تأكيد مطابقة التحويل البنكي</button>
      </div>`);
    expect(await page.evaluate(findOverflowingButtons)).toEqual([]);
  });

  test("live pages: no visible button label spills at phone widths", async ({
    page,
  }) => {
    const baseUrl = process.env.BUTTON_SWEEP_BASE_URL;
    test.skip(!baseUrl, "set BUTTON_SWEEP_BASE_URL to sweep a running app");
    const routes = (process.env.BUTTON_SWEEP_ROUTES ?? "/van-sales,/dashboard")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean);

    if (process.env.E2E_USERNAME && process.env.E2E_PASSWORD) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${baseUrl}/login`);
      await page.fill('input[name="username"]', process.env.E2E_USERNAME);
      await page.fill('input[name="password"]', process.env.E2E_PASSWORD);
      await page.click('button[type="submit"]');
      await page.waitForTimeout(3000);
    }

    const failures: string[] = [];
    for (const width of PHONE_WIDTHS) {
      await page.setViewportSize({ width, height: 844 });
      for (const route of routes) {
        await page.goto(`${baseUrl}${route}`);
        await page.waitForTimeout(1500);
        const broken = await page.evaluate(findOverflowingButtons);
        for (const b of broken) {
          failures.push(
            `${route} @${width}px: "${b.label}" ${b.reason} scroll ${b.scrollWidth}x${b.scrollHeight} box ${b.clientWidth}x${b.clientHeight}`,
          );
        }
      }
    }
    expect(failures, failures.join("\n")).toEqual([]);
  });
});

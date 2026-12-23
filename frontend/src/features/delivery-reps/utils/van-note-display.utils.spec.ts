import { describe, expect, it } from "vitest";
import { stripInternalTxTag } from "./van-note-display.utils";

describe("INV-VAN-TX-TAG-NEVER-DISPLAYED stripInternalTxTag", () => {
  it("strips the collection tag the owner saw live", () => {
    expect(
      stripInternalTxTag(
        "ملاحظة: سند تحصيل نقدي ميداني بواسطة المندوب (#COL-261223-0003) [tx:van_col_33e0bf94-3ff5-4a96-96a8-73b8fc765fd7]",
      ),
    ).toBe("ملاحظة: سند تحصيل نقدي ميداني بواسطة المندوب (#COL-261223-0003)");
  });

  it("strips a sale tag and a swap-only tag", () => {
    expect(
      stripInternalTxTag("فاتورة بيع ميداني من سيارة المندوب [tx:abc-1]"),
    ).toBe("فاتورة بيع ميداني من سيارة المندوب");
    expect(stripInternalTxTag("[tx:swap-retry-1]")).toBe("");
  });

  it("leaves plain notes, empty and null untouched", () => {
    expect(stripInternalTxTag("دفع العميل جزءاً وسيكمل غداً")).toBe(
      "دفع العميل جزءاً وسيكمل غداً",
    );
    expect(stripInternalTxTag("")).toBe("");
    expect(stripInternalTxTag(null)).toBe("");
    expect(stripInternalTxTag(undefined)).toBe("");
  });
});

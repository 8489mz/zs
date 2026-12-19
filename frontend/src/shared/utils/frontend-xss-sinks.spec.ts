/* Core Pack 3 Axis 4 guard: stored-XSS HTML sinks.
 *
 * `document.write`, `.innerHTML =` and `dangerouslySetInnerHTML` are banned
 * in frontend/src outside the one canonical opener
 * (`shared/utils/safe-print.ts` -> openSafePrintDocument, whose callers must
 * escapeHtml every interpolated tenant/user value) and the documented
 * allowlist below.
 *
 * The allowlist is a SHRINK-ONLY ceiling: each entry pins the exact current
 * sink count for a not-yet-migrated legacy site. Adding a sink anywhere
 * fails; removing one also fails until its allowlist entry is lowered or
 * deleted in the same change, so the ceiling can only move down.
 *
 * Wired into `npm run qa:architecture` (frontend/package.json) and run by
 * the normal vitest suite (guards:frontend -> test:run). */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const CANONICAL_OPENER = "src/shared/utils/safe-print.ts";
const SINK_PATTERN =
  /\.document\.write\s*\(|\bdocument\.write\s*\(|\.innerHTML\s*=|dangerouslySetInnerHTML/g;

const LEGACY_PRINT =
  "legacy print surface not yet migrated to openSafePrintDocument + escapeHtml (Axis 4 follow-up)";
const LEGACY_HELPER =
  "pre-existing shared print helper; migrate its callers/implementation in a follow-up, do not add sinks";
const GENERATED_SVG =
  "renders locally generated barcode/QR SVG markup only (no tenant/user HTML); keep generator output escaped";

interface AllowlistEntry {
  count: number;
  reason: string;
}

/** Shrink-only ceiling: 39 allowlisted sinks at Axis 4 landing. Lower only. */
const ALLOWLIST_CEILING = 39;

const ALLOWLIST: Record<string, AllowlistEntry> = {
  // Not-yet-migrated print surfaces (follow-up migration queue).
  "src/features/delivery-reps/components/van-load-requisitions/print-requisition.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/hr/components/payroll/payroll-review-item-modal/payroll-review-item-modal-payslip.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/hr/components/payroll/payroll-review-item-modal/payroll-review-item-modal-thermal-receipt.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/hr/pages/hr-payroll-page/hr-payroll-detailed-report.ts": {
    count: 1,
    reason: LEGACY_PRINT,
  },
  "src/features/hr/pages/hr-payroll-page/hr-payroll-signature-sheet.ts": {
    count: 1,
    reason: LEGACY_PRINT,
  },
  "src/features/maintenance/utils/maintenance-receipt.utils.ts": {
    count: 1,
    reason: LEGACY_PRINT,
  },
  "src/features/maritime-freight/utils/maritime-documents/print-air-waybill.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/maritime-freight/utils/maritime-documents/print-arrival-notice.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/maritime-freight/utils/maritime-documents/print-cargo-insurance-certificate.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/maritime-freight/utils/maritime-documents/print-carrier-dispute-note.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/maritime-freight/utils/maritime-documents/print-delivery-order.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/maritime-freight/utils/maritime-documents/print-freight-invoice.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/maritime-freight/utils/maritime-documents/print-freight-quotation.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/maritime-freight/utils/maritime-documents/print-job-profitability-sheet.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/maritime-freight/utils/maritime-documents/print-ocean-bill-of-lading.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/maritime-freight/utils/maritime-documents/print-shipping-instructions.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/maritime-freight/utils/maritime-documents/print-solas-vgm-certificate.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/maritime-freight/utils/maritime-documents/print-trucking-waybill.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/maritime-freight/utils/maritime-documents/print-warehouse-receipt.ts":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/pharmacy/components/DoseStickerPrintModal.tsx": {
    count: 1,
    reason: LEGACY_PRINT,
  },
  "src/features/settings/components/workspace-sections/marketplaces/marketplace-inbound-modals.tsx":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/settings/components/workspace-sections/marketplaces/marketplace-onboarding.tsx":
    { count: 1, reason: LEGACY_PRINT },
  "src/features/suppliers/lib/supplier-statement-print.ts": {
    count: 1,
    reason: LEGACY_PRINT,
  },
  // Pre-existing shared print helpers (incl. Carbon-speed receipt path —
  // untouched by Axis 4; migrate only with print-parity proof).
  "src/lib/browser-utils/print.ts": { count: 1, reason: LEGACY_HELPER },
  "src/lib/browser.ts": { count: 1, reason: LEGACY_HELPER },
  "src/lib/browser/print.ts": { count: 1, reason: LEGACY_HELPER },
  "src/lib/pos-printing/prep-day-dot.ts": { count: 1, reason: LEGACY_HELPER },
  "src/lib/small-receipt-printer.ts": { count: 1, reason: LEGACY_HELPER },
  // Locally generated barcode/QR SVG previews.
  "src/features/maintenance/components/MaintenanceReceiptModal.tsx": {
    count: 2,
    reason: GENERATED_SVG,
  },
  "src/features/pos/components/customer-display/CfdIdleView.tsx": {
    count: 1,
    reason: GENERATED_SVG,
  },
  "src/features/pos/components/customer-display/CfdScanningView.tsx": {
    count: 1,
    reason: GENERATED_SVG,
  },
  "src/features/pos/components/kiosk/KioskQrDialog.tsx": {
    count: 1,
    reason: GENERATED_SVG,
  },
  "src/features/products/components/BarcodePrintDialog.tsx": {
    count: 1,
    reason: GENERATED_SVG,
  },
  "src/features/products/components/ProductBarcodeDialog.tsx": {
    count: 1,
    reason: GENERATED_SVG,
  },
  "src/features/products/components/workspace-sections/BarcodeToolsCard.tsx": {
    count: 1,
    reason: GENERATED_SVG,
  },
  "src/features/settings/components/workspace-sections/owner-alerts/OwnerAlertsTelegramLinkCard.tsx":
    { count: 1, reason: GENERATED_SVG },
  "src/features/tradein/components/TradeInDisclaimerModal.tsx": {
    count: 1,
    reason: GENERATED_SVG,
  },
  "src/shared/components/TableQrPrintDialog.tsx": {
    count: 1,
    reason: GENERATED_SVG,
  },
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.(spec|test)\.(ts|tsx)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("frontend XSS sinks (Core Pack 3 Axis 4)", () => {
  const frontendDir = path.resolve(__dirname, "../../..");
  const counts = new Map<string, number>();
  for (const file of sourceFiles(path.join(frontendDir, "src"))) {
    const rel = path.relative(frontendDir, file).replaceAll(path.sep, "/");
    const found =
      fs.readFileSync(file, "utf8").match(SINK_PATTERN)?.length ?? 0;
    if (found > 0) counts.set(rel, found);
  }

  it("keeps the only un-allowlisted sink inside openSafePrintDocument", () => {
    expect(counts.get(CANONICAL_OPENER)).toBe(1);
    const unlisted = [...counts.keys()].filter(
      (file) => file !== CANONICAL_OPENER && !(file in ALLOWLIST),
    );
    expect(
      unlisted,
      "New HTML sink(s): use openSafePrintDocument + escapeHtml from @/shared/utils/safe-print instead of adding to the allowlist",
    ).toEqual([]);
  });

  it("holds every allowlisted file at or below its pinned count (shrink-only)", () => {
    for (const [file, entry] of Object.entries(ALLOWLIST)) {
      expect(
        entry.reason.length,
        `${file} needs a documented reason`,
      ).toBeGreaterThan(0);
      expect(
        counts.get(file) ?? 0,
        `${file}: sink count changed — migrate it, or lower/remove its allowlist entry in the same change (never raise it)`,
      ).toBe(entry.count);
    }
  });

  it("never raises the total allowlist ceiling", () => {
    const total = Object.values(ALLOWLIST).reduce(
      (sum, entry) => sum + entry.count,
      0,
    );
    expect(total).toBeLessThanOrEqual(ALLOWLIST_CEILING);
  });
});

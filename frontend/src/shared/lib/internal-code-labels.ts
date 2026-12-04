/*
 * One shared label map for internal/van codes (INV-VAN-INTERNAL-CODE-LABELS,
 * Round 9 P2 #3).
 *
 * Five label maps used to fall through to the raw internal code: the
 * journal entries page and the cash-movement page (van journal source
 * types), the treasury type map (rep remittance), the stock-movement
 * register (final issue), and the rep financial-ledger badges (ledger
 * entry types). Each map kept its own entries and echoed anything
 * unknown, so a new van code showed up as raw snake_case on screen.
 *
 * This module is the single source for those codes. Every map keeps
 * its own entries and falls through here; anything still unmapped
 * renders as "unknown type" and never as the raw code. The map holds
 * only codes whose writers are verified in the backend (the named
 * codes plus their same-writer siblings, which the same screens
 * show); it deliberately does not guess labels for other streams.
 *
 * The module is pure — no imports — so the backend spec can import
 * it identically to the frontend call sites, and the Arabic labels
 * follow the wording the writers themselves use in the journal
 * descriptions and notes.
 */

export const UNKNOWN_INTERNAL_CODE_LABEL = 'نوع غير معروف';
export const UNKNOWN_INTERNAL_CODE_LABEL_EN = 'Unknown type';

export type InternalCodeLabel = { ar: string; en: string };

export const INTERNAL_CODE_LABELS: Record<string, InternalCodeLabel> = {
  // Journal source types (van posting slices).
  van_field_collection: { ar: 'تحصيل ميداني', en: 'Field Collection' },
  van_trip_settlement: { ar: 'تسوية رحلة', en: 'Trip Settlement' },
  van_load_transfer: { ar: 'تحميل سيارة توزيع', en: 'Van Load Transfer' },
  van_unload_transfer: { ar: 'تفريغ سيارة توزيع', en: 'Van Unload Transfer' },
  van_field_return: { ar: 'مرتجع ميداني', en: 'Field Return' },
  van_damaged_swap: { ar: 'استبدال تالف', en: 'Damaged Swap' },
  delivery_rep_settlement: { ar: 'تسوية مندوب توصيل', en: 'Delivery Rep Settlement' },
  // Treasury transaction type (trip settlement remittance).
  rep_cash_remittance: { ar: 'توريد نقدية مندوب', en: 'Rep Cash Remittance' },
  // Stock-movement types (transfer final issue).
  transfer_final_issue: { ar: 'صرف نهائي', en: 'Final Issue' },
  transfer_final_issue_reversal: { ar: 'عكس صرف نهائي', en: 'Final Issue Reversal' },
  // Rep financial-ledger entry types (trip settlement rows).
  stock_overage: { ar: 'فائض بضاعة ومخزون', en: 'Stock Overage' },
  cash_remittance: { ar: 'توريد نقدية مندوب', en: 'Rep Cash Remittance' },
};

/**
 * Label for an internal code. A mapped code returns its label; an
 * unmapped non-empty code returns the unknown-type label, never the
 * raw code; an empty code returns '' so call sites keep their own
 * empty display (blank, dash, or the generic fallback).
 */
export function labelInternalCode(code: string | null | undefined, isEn = false): string {
  const key = String(code || '')
    .trim()
    .toLowerCase();
  if (!key) return '';
  const entry = INTERNAL_CODE_LABELS[key];
  if (!entry) return isEn ? UNKNOWN_INTERNAL_CODE_LABEL_EN : UNKNOWN_INTERNAL_CODE_LABEL;
  return isEn ? entry.en : entry.ar;
}

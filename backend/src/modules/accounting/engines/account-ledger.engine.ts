import { roundMoney, type MoneyDigits } from './money-minor-units.engine';

export type JournalSourceLinkKind =
  | 'shortage_case'
  | 'van_trip'
  | 'sale'
  | 'purchase'
  | 'customer_payment'
  | 'supplier_payment'
  | 'inventory'
  | 'manual'
  | 'opening_balance'
  | 'other';

export interface JournalSourceLink {
  kind: JournalSourceLinkKind;
  labelAr: string;
  labelEn: string;
  route: string | null;
  entityId: number | null;
  isHistoricalUnlinked: boolean;
}

export interface AccountLedgerRawLine {
  lineId: number;
  journalEntryId: number;
  entryNo: string;
  entryDate: string | Date;
  postedAt: string | Date | null;
  description: string;
  lineDescription: string;
  sourceType: string;
  sourceId: number | null;
  debit: number;
  credit: number;
  repName: string | null;
  costCenterName: string | null;
  createdByName: string | null;
  postedByName: string | null;
  reversedByEntryId: number | null;
  reversalOfEntryId: number | null;
  resolutionSettlementItemId?: number | null;
}

export interface AccountLedgerEntryRow {
  lineId: string;
  journalEntryId: string;
  entryNo: string;
  entryDate: string;
  postedAt: string | null;
  description: string;
  lineDescription: string;
  sourceType: string;
  sourceId: string;
  sourceLink: JournalSourceLink;
  debit: number;
  credit: number;
  runningBalance: number;
  repName: string;
  costCenterName: string;
  createdByName: string;
  postedByName: string;
  reversedByEntryId: string | null;
  reversalOfEntryId: string | null;
  isReversed: boolean;
  isReversal: boolean;
}

/**
 * Pure resolver mapping a posted journal's (source_type, source_id) to a safe
 * clickable drill-down target. Never fabricates links for manual entries or
 * legacy entries that carry no source_id.
 */
export function resolveJournalSourceLink(
  sourceTypeRaw: string | null | undefined,
  sourceIdRaw: number | string | null | undefined,
  extra?: { resolutionSettlementItemId?: number | null },
): JournalSourceLink {
  const sourceType = String(sourceTypeRaw || 'manual').trim();
  const parsedId = Number(sourceIdRaw || 0);
  const sourceId = Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : null;

  if (sourceType === 'manual') {
    return {
      kind: 'manual',
      labelAr: 'قيد يدوي — لا يوجد مستند تشغيلي مرتبط',
      labelEn: 'Manual entry — no operational document linked',
      route: null,
      entityId: null,
      isHistoricalUnlinked: false,
    };
  }

  if (sourceType === 'opening_balance') {
    return {
      kind: 'opening_balance',
      labelAr: 'قيد رصيد افتتاحي',
      labelEn: 'Opening balance entry',
      route: null,
      entityId: sourceId,
      isHistoricalUnlinked: false,
    };
  }

  // Shortage-resolution journals point source_id to van_shortage_resolutions.id,
  // while the unified Shortage Case page is addressed by settlement_item_id.
  if (
    sourceType === 'rep_shortage_waiver_reversal' ||
    sourceType === 'rep_shortage_transfer_settlement'
  ) {
    const caseId =
      extra?.resolutionSettlementItemId && extra.resolutionSettlementItemId > 0
        ? Number(extra.resolutionSettlementItemId)
        : sourceId;
    if (caseId) {
      return {
        kind: 'shortage_case',
        labelAr: `ملف العجز #${caseId}`,
        labelEn: `Shortage Case #${caseId}`,
        route: `/delivery-reps/shortages/${caseId}`,
        entityId: caseId,
        isHistoricalUnlinked: false,
      };
    }
  }

  if (
    sourceType === 'rep_shortage_waiver' ||
    sourceType === 'rep_shortage_cash_collection' ||
    sourceType === 'rep_expense_reimbursement_payout'
  ) {
    if (sourceId) {
      return {
        kind: 'shortage_case',
        labelAr: `ملف العجز / التسوية #${sourceId}`,
        labelEn: `Shortage Case #${sourceId}`,
        route: `/delivery-reps/shortages/${sourceId}`,
        entityId: sourceId,
        isHistoricalUnlinked: false,
      };
    }
  }

  if (
    sourceType === 'van_trip_settlement' ||
    sourceType === 'van_load_transfer' ||
    sourceType === 'van_unload_transfer'
  ) {
    if (sourceId) {
      return {
        kind: 'van_trip',
        labelAr: `رحلة توزيع #${sourceId}`,
        labelEn: `Van Trip #${sourceId}`,
        route: `/inventory/van-sales?tab=trips&tripId=${sourceId}`,
        entityId: sourceId,
        isHistoricalUnlinked: false,
      };
    }
  }

  if (
    sourceType === 'sale' ||
    sourceType === 'sale_edit' ||
    sourceType === 'sale_edit_reversal' ||
    sourceType === 'sale_reversal' ||
    sourceType === 'sale_cancel' ||
    sourceType === 'delivery_rep_settlement' ||
    sourceType === 'delivery_rep_prepaid_variance'
  ) {
    if (sourceId) {
      return {
        kind: 'sale',
        labelAr: `فاتورة بيع #${sourceId}`,
        labelEn: `Sale #${sourceId}`,
        route: `/sales/invoices?saleId=${sourceId}`,
        entityId: sourceId,
        isHistoricalUnlinked: false,
      };
    }
  }

  if (
    sourceType === 'purchase' ||
    sourceType === 'purchase_return' ||
    sourceType === 'purchase_reversal' ||
    sourceType === 'purchase_cancel'
  ) {
    if (sourceId) {
      return {
        kind: 'purchase',
        labelAr: `فاتورة مشتريات #${sourceId}`,
        labelEn: `Purchase #${sourceId}`,
        route: `/purchases?purchaseId=${sourceId}`,
        entityId: sourceId,
        isHistoricalUnlinked: false,
      };
    }
  }

  if (
    sourceType === 'van_field_collection' ||
    sourceType === 'van_field_collection_reversal' ||
    sourceType === 'customer_payment' ||
    sourceType === 'customer_payment_reversal'
  ) {
    if (sourceId) {
      return {
        kind: 'customer_payment',
        labelAr: `تحصيل عميل #${sourceId}`,
        labelEn: `Customer Payment #${sourceId}`,
        route: `/accounting/receivables-payables`,
        entityId: sourceId,
        isHistoricalUnlinked: false,
      };
    }
  }

  if (
    sourceType === 'supplier_payment' ||
    sourceType === 'supplier_payment_reversal' ||
    sourceType === 'supplier_payment_schedule_settlement'
  ) {
    if (sourceId) {
      return {
        kind: 'supplier_payment',
        labelAr: `سداد مورد #${sourceId}`,
        labelEn: `Supplier Payment #${sourceId}`,
        route: `/accounting/receivables-payables`,
        entityId: sourceId,
        isHistoricalUnlinked: false,
      };
    }
  }

  if (
    sourceType === 'inventory_adjustment' ||
    sourceType === 'damaged_stock' ||
    sourceType === 'stock_count'
  ) {
    if (sourceId) {
      return {
        kind: 'inventory',
        labelAr: `حركة مخزون #${sourceId}`,
        labelEn: `Inventory Movement #${sourceId}`,
        route: `/inventory/adjustments`,
        entityId: sourceId,
        isHistoricalUnlinked: false,
      };
    }
  }

  if (!sourceId) {
    return {
      kind: 'other',
      labelAr: 'قيد تاريخي بدون رابط مستند مباشر',
      labelEn: 'Historical entry without direct source link',
      route: null,
      entityId: null,
      isHistoricalUnlinked: true,
    };
  }

  return {
    kind: 'other',
    labelAr: `مستند #${sourceId}`,
    labelEn: `Document #${sourceId}`,
    route: null,
    entityId: sourceId,
    isHistoricalUnlinked: false,
  };
}

/**
 * Orient a debit/credit movement according to an account's normal balance.
 */
export function signedAccountDelta(
  normalBalance: string,
  debit: number,
  credit: number,
  digits: MoneyDigits = 2,
): number {
  const d = Number.isFinite(Number(debit)) ? Number(debit) : 0;
  const c = Number.isFinite(Number(credit)) ? Number(credit) : 0;
  const delta = normalBalance === 'credit' ? c - d : d - c;
  return roundMoney(delta, digits);
}

/**
 * Pure calculation of chronological running balances for a contiguous slice
 * starting from `startingBalance` (opening balance + sum of any prior lines
 * before the current page).
 */
export function buildAccountLedgerRows(
  lines: AccountLedgerRawLine[],
  startingBalance: number,
  normalBalance: string,
  digits: MoneyDigits = 2,
): AccountLedgerEntryRow[] {
  let running = roundMoney(Number(startingBalance || 0), digits);
  return lines.map((line) => {
    const debit = roundMoney(Number(line.debit || 0), digits);
    const credit = roundMoney(Number(line.credit || 0), digits);
    running = roundMoney(running + signedAccountDelta(normalBalance, debit, credit, digits), digits);
    const sourceIdNum = line.sourceId != null && Number(line.sourceId) > 0 ? Number(line.sourceId) : null;
    const reversedBy = line.reversedByEntryId != null && Number(line.reversedByEntryId) > 0 ? Number(line.reversedByEntryId) : null;
    const reversalOf = line.reversalOfEntryId != null && Number(line.reversalOfEntryId) > 0 ? Number(line.reversalOfEntryId) : null;
    return {
      lineId: String(line.lineId),
      journalEntryId: String(line.journalEntryId),
      entryNo: String(line.entryNo || ''),
      entryDate: line.entryDate instanceof Date ? line.entryDate.toISOString() : String(line.entryDate || ''),
      postedAt: line.postedAt instanceof Date ? line.postedAt.toISOString() : line.postedAt ? String(line.postedAt) : null,
      description: String(line.description || ''),
      lineDescription: String(line.lineDescription || ''),
      sourceType: String(line.sourceType || 'manual'),
      sourceId: sourceIdNum ? String(sourceIdNum) : '',
      sourceLink: resolveJournalSourceLink(line.sourceType, sourceIdNum, {
        resolutionSettlementItemId: line.resolutionSettlementItemId ?? null,
      }),
      debit,
      credit,
      runningBalance: running,
      repName: String(line.repName || ''),
      costCenterName: String(line.costCenterName || ''),
      createdByName: String(line.createdByName || ''),
      postedByName: String(line.postedByName || ''),
      reversedByEntryId: reversedBy ? String(reversedBy) : null,
      reversalOfEntryId: reversalOf ? String(reversalOf) : null,
      isReversed: Boolean(reversedBy),
      isReversal: Boolean(reversalOf),
    };
  });
}

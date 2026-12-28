import { roundMoney } from './van-reports-money.helper';
import { countVisits, expectedTripCash, splitPaymentLegs, type ClassifiedVisit } from './van-reports.engine';
import type { AggregateInput, RepAggregate } from './van-reports-aggregate.types';

export type {
  AggregateCollectionRow,
  AggregateInput,
  AggregateReturnRow,
  AggregateSaleRow,
  AggregateSettlementRow,
  AggregateTripRow,
  RepAggregate,
} from './van-reports-aggregate.types';

/**
 * Van reports V1 aggregation: period rows (already tenant- and
 * filter-scoped) folded into cards, per-rep rows and totals. Pure —
 * the acceptance spec drives this exact code. Receipts come from
 * documents (cash + electronic legs + all collections, cash returns
 * reduce cash in hand); expected hand-over is per trip from the
 * counter already net of cash returns; shortage/overage never net;
 * net credit = (credit sales − credit returns) − collections, with
 * swap price difference kept as its own line.
 */

const ELECTRONIC_COLLECTION_CHANNELS = new Set(['instapay', 'wallet', 'bank', 'card']);

export function isElectronicCollectionChannel(channel: string): boolean {
  return ELECTRONIC_COLLECTION_CHANNELS.has(String(channel || '').trim());
}

function blankRep(repId: number, repName: string): RepAggregate {
  return {
    repId,
    repName,
    tripCount: 0,
    hasOpenTrip: false,
    netSalesInclTax: 0,
    grossSales: 0,
    netBeforeTax: 0,
    taxAmount: 0,
    cashSales: 0,
    creditSales: 0,
    electronicSales: 0,
    unverifiedSplitAmount: 0,
    invoiceCount: 0,
    approvedReturns: 0,
    returnsPct: 0,
    pendingReturnsCount: 0,
    creditCollections: 0,
    creditCollectionsCash: 0,
    creditCollectionsElectronic: 0,
    netCreditMovement: 0,
    swapPriceDiff: 0,
    expenses: 0,
    expectedCashToHandOver: 0,
    expenseReimbursementDue: 0,
    shortage: 0,
    overage: 0,
    hasSettledTrip: false,
    visits: countVisits([]),
  };
}

export function aggregateVanReports(input: AggregateInput) {
  const digits = input.digits ?? 2;
  const money = (value: number) => roundMoney(value, digits);
  const byRep = new Map<number, RepAggregate>();
  const repOf = (repId: number) => {
    let rep = byRep.get(repId);
    if (!rep) {
      rep = blankRep(repId, '');
      byRep.set(repId, rep);
    }
    return rep;
  };
  for (const rep of input.reps) repOf(rep.repId).repName = rep.repName;

  // Per-rep scratch that must not leak into the output shape.
  const scratch = new Map<
    number,
    { grossTax: number; returnTax: number; creditReturns: number; cashReturns: number }
  >();
  const scratchOf = (repId: number) => {
    let row = scratch.get(repId);
    if (!row) {
      row = { grossTax: 0, returnTax: 0, creditReturns: 0, cashReturns: 0 };
      scratch.set(repId, row);
    }
    return row;
  };

  for (const sale of input.sales) {
    const rep = repOf(sale.repId);
    const legs = splitPaymentLegs(sale.paymentType, sale.total, sale.splitCreditLeg, digits);
    rep.grossSales += Number(sale.total || 0);
    rep.invoiceCount += 1;
    rep.cashSales += legs.cashLeg;
    rep.creditSales += legs.creditLeg;
    rep.electronicSales += legs.electronicLeg;
    rep.unverifiedSplitAmount += legs.unverifiedSplitAmount;
    scratchOf(sale.repId).grossTax += Number(sale.taxAmount || 0);
  }
  for (const ret of input.approvedReturns) {
    const rep = repOf(ret.repId);
    rep.approvedReturns += Number(ret.totalAmount || 0);
    scratchOf(ret.repId).returnTax += Number(ret.taxShare || 0);
    const total = Number(ret.totalAmount || 0);
    scratchOf(ret.repId).creditReturns +=
      ret.creditAmount ?? (ret.refundMethod === 'credit' || ret.refundMethod === 'account' ? total : 0);
    scratchOf(ret.repId).cashReturns += ret.cashAmount ?? (ret.refundMethod === 'cash' ? total : 0);
  }
  for (const collection of input.collections) {
    const rep = repOf(collection.repId);
    const amount = Number(collection.amount || 0);
    rep.creditCollections += amount;
    if (isElectronicCollectionChannel(collection.paymentChannel)) rep.creditCollectionsElectronic += amount;
    else rep.creditCollectionsCash += amount;
  }
  for (const trip of input.trips) {
    const rep = repOf(trip.repId);
    const expected = expectedTripCash(trip.cashCollected, trip.expenses, digits);
    rep.tripCount += 1;
    // A settled trip counts as settled even with zero cash variance
    // (no shortage/overage row) — status is the source, not variance.
    if (trip.status === 'settled') rep.hasSettledTrip = true;
    rep.expenses += Number(trip.expenses || 0);
    rep.expectedCashToHandOver += expected.expectedCashToHandOver;
    rep.expenseReimbursementDue += expected.expenseReimbursementDue;
  }
  for (const settlement of input.settlements) {
    const rep = repOf(settlement.repId);
    if (settlement.entryType === 'cash_shortage') rep.shortage += Number(settlement.amount || 0);
    if (settlement.entryType === 'cash_overage') rep.overage += Number(settlement.amount || 0);
  }
  for (const swap of input.swaps) repOf(swap.repId).swapPriceDiff += Number(swap.priceDifference || 0);

  const visitsByRep = new Map<number, ClassifiedVisit[]>();
  for (const visit of input.visits) {
    const list = visitsByRep.get(visit.repId) ?? [];
    list.push(visit);
    visitsByRep.set(visit.repId, list);
  }

  let cashReturnsTotal = 0;
  const reps = [...byRep.values()]
    .sort((a, b) => b.netSalesInclTax - a.netSalesInclTax || a.repId - b.repId)
    .map((rep) => {
      const extra = scratchOf(rep.repId);
      cashReturnsTotal += extra.cashReturns;
      rep.grossSales = money(rep.grossSales);
      rep.approvedReturns = money(rep.approvedReturns);
      rep.netSalesInclTax = money(rep.grossSales - rep.approvedReturns);
      rep.taxAmount = money(extra.grossTax - extra.returnTax);
      rep.netBeforeTax = money(rep.netSalesInclTax - rep.taxAmount);
      rep.cashSales = money(rep.cashSales);
      rep.creditSales = money(rep.creditSales);
      rep.electronicSales = money(rep.electronicSales);
      rep.unverifiedSplitAmount = money(rep.unverifiedSplitAmount);
      rep.returnsPct = rep.grossSales ? roundMoney((rep.approvedReturns / rep.grossSales) * 100, 2) : 0;
      rep.pendingReturnsCount = input.pendingReturnsByRep.get(rep.repId) ?? 0;
      rep.creditCollections = money(rep.creditCollections);
      rep.creditCollectionsCash = money(rep.creditCollectionsCash);
      rep.creditCollectionsElectronic = money(rep.creditCollectionsElectronic);
      rep.netCreditMovement = money(rep.creditSales - extra.creditReturns - rep.creditCollections);
      rep.swapPriceDiff = money(rep.swapPriceDiff);
      rep.expenses = money(rep.expenses);
      rep.expectedCashToHandOver = money(rep.expectedCashToHandOver);
      rep.expenseReimbursementDue = money(rep.expenseReimbursementDue);
      rep.shortage = money(rep.shortage);
      rep.overage = money(rep.overage);
      rep.hasOpenTrip = input.openTripRepIds.has(rep.repId);
      rep.visits = countVisits(visitsByRep.get(rep.repId) ?? []);
      return rep;
    })
    .sort((a, b) => b.netSalesInclTax - a.netSalesInclTax || a.repId - b.repId);

  const sum = (pick: (rep: RepAggregate) => number) => money(reps.reduce((acc, rep) => acc + pick(rep), 0));
  const totals = {
    repId: 0,
    repName: '',
    hasOpenTrip: reps.some((rep) => rep.hasOpenTrip),
    hasSettledTrip: reps.some((rep) => rep.hasSettledTrip),
    tripCount: reps.reduce((acc, rep) => acc + rep.tripCount, 0),
    netSalesInclTax: sum((r) => r.netSalesInclTax),
    grossSales: sum((r) => r.grossSales),
    netBeforeTax: sum((r) => r.netBeforeTax),
    taxAmount: sum((r) => r.taxAmount),
    cashSales: sum((r) => r.cashSales),
    creditSales: sum((r) => r.creditSales),
    electronicSales: sum((r) => r.electronicSales),
    unverifiedSplitAmount: sum((r) => r.unverifiedSplitAmount),
    invoiceCount: reps.reduce((acc, rep) => acc + rep.invoiceCount, 0),
    approvedReturns: sum((r) => r.approvedReturns),
    returnsPct: 0,
    pendingReturnsCount: reps.reduce((acc, rep) => acc + rep.pendingReturnsCount, 0),
    creditCollections: sum((r) => r.creditCollections),
    creditCollectionsCash: sum((r) => r.creditCollectionsCash),
    creditCollectionsElectronic: sum((r) => r.creditCollectionsElectronic),
    netCreditMovement: sum((r) => r.netCreditMovement),
    swapPriceDiff: sum((r) => r.swapPriceDiff),
    expenses: sum((r) => r.expenses),
    expectedCashToHandOver: sum((r) => r.expectedCashToHandOver),
    expenseReimbursementDue: sum((r) => r.expenseReimbursementDue),
    shortage: sum((r) => r.shortage),
    overage: sum((r) => r.overage),
    visits: countVisits(input.visits),
  };
  totals.returnsPct = totals.grossSales ? roundMoney((totals.approvedReturns / totals.grossSales) * 100, 2) : 0;

  const receiptsCashSales = money(totals.cashSales - cashReturnsTotal);
  const receipts = {
    total: money(
      receiptsCashSales + totals.electronicSales + totals.creditCollectionsCash + totals.creditCollectionsElectronic,
    ),
    cashInHand: money(receiptsCashSales + totals.creditCollectionsCash),
    electronic: money(totals.electronicSales + totals.creditCollectionsElectronic),
    cashSales: receiptsCashSales,
    electronicSales: totals.electronicSales,
    creditCollectionsCash: totals.creditCollectionsCash,
    creditCollectionsElectronic: totals.creditCollectionsElectronic,
  };

  const cards = {
    netSales: {
      netSalesInclTax: totals.netSalesInclTax,
      grossSales: totals.grossSales,
      approvedReturns: totals.approvedReturns,
      invoiceCount: totals.invoiceCount,
      netBeforeTax: totals.netBeforeTax,
      taxAmount: totals.taxAmount,
      unverifiedSplitAmount: totals.unverifiedSplitAmount,
      posOnTripCount: input.posOnTripCount,
    },
    paymentMix: {
      cashSales: totals.cashSales,
      creditSales: totals.creditSales,
      electronicSales: totals.electronicSales,
      unverifiedSplitAmount: totals.unverifiedSplitAmount,
    },
    receipts,
    cashToHandOver: {
      expectedCashToHandOver: totals.expectedCashToHandOver,
      expenseReimbursementDue: totals.expenseReimbursementDue,
      expenses: totals.expenses,
      shortage: totals.shortage,
      overage: totals.overage,
    },
    visits: totals.visits,
  };

  return { cards, reps, totals: { ...totals, receipts } };
}

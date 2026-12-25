import type { MoneyDigits } from './van-reports-money.helper';
import type { ClassifiedVisit, VisitCounts } from './van-reports.engine';

/** Row shapes fed to the van reports V1 aggregation engine. */

export interface AggregateSaleRow {
  repId: number;
  total: number;
  taxAmount: number;
  paymentType: string;
  splitCreditLeg: number | null;
}

export interface AggregateCollectionRow {
  repId: number;
  amount: number;
  paymentChannel: string;
}

export interface AggregateReturnRow {
  repId: number;
  totalAmount: number;
  refundMethod: string;
  /** Tax share of the return, from the linked sale; 0 when unknown. */
  taxShare: number;
  /** Refund split of a mixed return; when absent it follows refundMethod. */
  cashAmount?: number;
  creditAmount?: number;
}

export interface AggregateTripRow {
  repId: number;
  status?: string;
  cashCollected: number;
  expenses: number;
}

export interface AggregateSettlementRow {
  repId: number;
  entryType: string;
  amount: number;
}

export interface AggregateInput {
  reps: Array<{ repId: number; repName: string }>;
  sales: AggregateSaleRow[];
  collections: AggregateCollectionRow[];
  approvedReturns: AggregateReturnRow[];
  trips: AggregateTripRow[];
  settlements: AggregateSettlementRow[];
  swaps: Array<{ repId: number; priceDifference: number }>;
  visits: ClassifiedVisit[];
  pendingReturnsByRep: Map<number, number>;
  openTripRepIds: Set<number>;
  posOnTripCount: number;
  digits?: MoneyDigits;
}

export interface RepAggregate {
  repId: number;
  repName: string;
  tripCount: number;
  hasOpenTrip: boolean;
  netSalesInclTax: number;
  grossSales: number;
  netBeforeTax: number;
  taxAmount: number;
  cashSales: number;
  creditSales: number;
  electronicSales: number;
  unverifiedSplitAmount: number;
  invoiceCount: number;
  approvedReturns: number;
  returnsPct: number;
  pendingReturnsCount: number;
  creditCollections: number;
  creditCollectionsCash: number;
  creditCollectionsElectronic: number;
  netCreditMovement: number;
  swapPriceDiff: number;
  expenses: number;
  expectedCashToHandOver: number;
  expenseReimbursementDue: number;
  shortage: number;
  overage: number;
  hasSettledTrip: boolean;
  visits: VisitCounts;
}

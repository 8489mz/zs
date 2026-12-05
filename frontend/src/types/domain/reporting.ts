export interface AuditLog {
  id: string;
  action: string;
  details: string;
  detailsSummary?: string;
  createdAt: string;
  created_at?: string;
  createdByName?: string;
  createdBy?: string;
}

export interface ReportSummary {
  sales: {
    count: number;
    total: number;
    netSales: number;
  };
  purchases: {
    count: number;
    total: number;
    netPurchases: number;
  };
  expenses: {
    count: number;
    total: number;
    /* INV-REPORTS-OPERATING-MATERIALS-6900: total is the recorded
    expenses-table figure PLUS the final-issue 6900 amount (which has
    no expenses row). Optional so old cached payloads still
    type-check; the sections fall back to total − materials. */
    recordedTotal?: number;
    operatingMaterialsTotal?: number;
    operatingMaterialsAccountCode?: string;
    operatingMaterialsLabel?: string;
  };
  services?: {
    count?: number;
    total: number;
  };
  returns: {
    count: number;
    total: number;
    salesTotal?: number;
    purchasesTotal?: number;
  };
  treasury: {
    cashIn: number;
    cashOut: number;
    net: number;
  };
  commercial: {
    grossProfit: number;
    grossMarginPercent: number;
    netOperatingProfit: number;
    cogs?: number;
    informationalOnlyPurchasesInPeriod?: number;
  };
  delivery?: {
    count: number;
    total: number;
    mode: 'freelance_courier' | 'store_fleet' | string;
    storeProfit: number;
    freelanceCount?: number;
    freelanceTotal?: number;
    storeFleetCount?: number;
    storeFleetTotal?: number;
    storeFleetCourierShare?: number;
    commissionRate?: number;
  };
  topProducts?: Array<{
    name: string;
    qty: number;
    revenue: number;
  }>;
}

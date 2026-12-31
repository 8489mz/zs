import { TenantPackageError } from './transfer-package-codec';

export type RemapLookupKind = 'id' | 'serial_id' | 'service_composite' | 'none';

export interface PolymorphicTargetSpec {
  targetTable: string | null; // null means no numeric entity reference (e.g. manual / opening_balance with source_id = 0)
  lookup?: RemapLookupKind;
  note?: string;
}

/**
 * Exhaustive mapping of `journal_entries.source_type` -> target table.
 * Verified against all 95 source_type emitters in `backend/src/`.
 *
 * Special rules handled by `resolveJournalSourceTarget`:
 *  - Any `<base>_reversal` inherits `<base>` when `<base>` is registered (e.g. `sale_reversal` -> `sales`).
 *  - `pdc_cheque_*` -> `accounting_cheques` (`id`).
 *  - `cash_drawer_*` -> `treasury_transactions` (`id`).
 *  - `maritime_container_deposit_*` -> `maritime_containers` (`id`).
 *  - `service` / `service_reversal` -> `services` using `service_composite` encoding (`${serviceId}000${revision}`).
 */
export const JOURNAL_SOURCE_TYPE_MAP: Record<string, PolymorphicTargetSpec> = {
  // Core sales / returns / POS / delivery
  sale: { targetTable: 'sales' },
  sale_edit: { targetTable: 'sales' },
  sale_reversal: { targetTable: 'sales' },
  sale_courier_cash_payout: { targetTable: 'sales' },
  delivery_custody_reclassification: { targetTable: 'sales' },
  delivery_rep_settlement: { targetTable: 'sales' },
  delivery_rep_prepaid_variance: { targetTable: 'sales' },
  sales_return: { targetTable: 'return_documents' },
  return: { targetTable: 'return_documents' },
  purchase_return: { targetTable: 'return_documents' },

  // Purchases / suppliers / expenses / treasury
  purchase: { targetTable: 'purchases' },
  purchase_reversal: { targetTable: 'purchases' },
  purchase_landed_cost: { targetTable: 'purchases' },
  goods_receipt: { targetTable: 'goods_receipt_notes' },
  supplier_bill: { targetTable: 'supplier_bills' },
  supplier_payment: { targetTable: 'supplier_payments' },
  supplier_advance_application: { targetTable: 'supplier_payments' },
  supplier_payment_schedule_settlement: { targetTable: 'supplier_payment_schedule_logs' },
  supplier_opening_balance: { targetTable: 'suppliers' },
  customer_payment: { targetTable: 'customer_payments' },
  customer_opening_balance: { targetTable: 'customers' },
  customer_installment_interest: { targetTable: 'customer_installment_plans' },
  installment_interest_accrual: { targetTable: 'accounting_installment_interest' },
  expense: { targetTable: 'expenses' },
  expense_reversal: { targetTable: 'expenses' },
  treasury_transfer: { targetTable: 'treasury_transfers' },
  owner_drawing: { targetTable: 'treasury_owner_drawings' },
  owner_injection: { targetTable: 'treasury_owner_drawings' },
  treasury_count_adjustment: { targetTable: 'treasury_reconciliations' },
  withholding_tax_remittance: { targetTable: 'withholding_tax_transactions' },
  marketplace_settlement: { targetTable: 'accounting_marketplace_settlements' },

  // Cash drawer / cashier shifts
  cash_drawer_movement_reversal: { targetTable: 'treasury_transactions' },
  cashier_shift_variance: { targetTable: 'cashier_shifts' },
  cashier_shift_safe_sweep: { targetTable: 'cashier_shifts' },
  cashier_shift_variance_adj: { targetTable: 'sales' },

  // Inventory / manufacturing / services / trade-in / food waste
  catalog_opening_stock: { targetTable: 'products' },
  import_opening_stock: { targetTable: 'stock_movements' },
  inventory_adjustment: { targetTable: 'stock_movements' },
  damaged_stock: { targetTable: 'damaged_stock_records' },
  food_waste: { targetTable: 'restaurant_food_waste_logs' },
  manager_comp: { targetTable: 'restaurant_manager_comps' },
  stock_count: { targetTable: 'stock_count_sessions' },
  stock_count_chunk: { targetTable: 'stock_count_sessions' },
  manufacturing_work_order: { targetTable: 'manufacturing_work_orders' },
  manufacturing_unbuild_order: { targetTable: 'manufacturing_unbuild_orders' },
  service: { targetTable: 'services', lookup: 'service_composite' },
  service_reversal: { targetTable: 'services', lookup: 'service_composite' },
  trade_in: { targetTable: 'trade_in_transactions' },

  // Fixed assets / fiscal years / manual / forex / opening balances
  depreciation: { targetTable: 'fixed_assets' },
  fixed_asset_acquisition: { targetTable: 'fixed_assets' },
  fixed_asset_disposal: { targetTable: 'fixed_assets' },
  fixed_asset_depreciation: { targetTable: 'fixed_assets' },
  fiscal_year_closing: { targetTable: 'accounting_fiscal_years' },
  fiscal_year_reopen: { targetTable: 'accounting_fiscal_years' },
  fiscal_close: { targetTable: 'accounting_fiscal_years' },
  fiscal_year_close: { targetTable: 'accounting_fiscal_years' },
  fiscal_period_close: { targetTable: 'accounting_fiscal_periods' },
  forex_revaluation: {
    targetTable: null,
    lookup: 'none',
    note: 'source_id is 0; linked via forex_revaluation_runs.journal_entry_id',
  },
  manual: { targetTable: null, lookup: 'none' },
  opening_balance: { targetTable: null, lookup: 'none' },
  bank_fee_adjustment: { targetTable: 'bank_statement_lines' },

  // Van sales / field delivery
  van_trip_settlement: { targetTable: 'van_sales_trips' },
  van_load_transfer: { targetTable: 'van_sales_trips' },
  van_unload_transfer: { targetTable: 'van_sales_trips' },
  van_field_collection: { targetTable: 'customer_payments' },
  van_field_collection_reclassification: { targetTable: 'customer_payments' },
  van_field_sale_reclassification: { targetTable: 'sales' },
  van_field_return: { targetTable: 'van_field_returns' },
  van_late_discount: { targetTable: 'van_late_discounts' },
  van_damaged_swap: { targetTable: 'van_damaged_swaps' },
  rep_shortage_cash_collection: { targetTable: 'van_rep_financial_settlements' },
  rep_shortage_waiver: { targetTable: 'van_rep_financial_settlements' },
  rep_shortage_waiver_reversal: { targetTable: 'van_shortage_resolutions' },
  rep_shortage_transfer_settlement: { targetTable: 'van_shortage_resolutions' },

  // Maintenance & Pharmacy
  maintenance_advance: { targetTable: 'maintenance_tickets' },
  maintenance_advance_refund: { targetTable: 'maintenance_tickets' },
  maintenance_delivery: { targetTable: 'maintenance_tickets' },
  maintenance_part_issue: { targetTable: 'stock_movements' },
  maintenance_part_return: { targetTable: 'stock_movements' },
  pharmacy_clinical_service: { targetTable: 'pharmacy_clinical_services' },
  pharmacy_prescription_cash: { targetTable: 'pharmacy_prescriptions' },

  // HR & Payroll
  hr_payroll_accrual: { targetTable: 'hr_payroll_runs' },
  hr_payroll_payment: { targetTable: 'hr_payroll_runs' },
  hr_payroll_item_payment: { targetTable: 'hr_payroll_run_items' },
  hr_employee_loan_disbursement: { targetTable: 'hr_employee_loans' },
  hr_employee_loan_repayment: { targetTable: 'hr_employee_ledger' },
  hr_end_of_service_settlement: { targetTable: 'hr_end_of_service_settlements' },

  // Import-Sales (uses `serial_id` on UUID-PK tables, and `id` on bigint-PK tables)
  import_broker_advance: { targetTable: 'import_broker_advances', lookup: 'serial_id' },
  import_broker_expense: { targetTable: 'import_broker_expenses', lookup: 'serial_id' },
  import_container_deposit: { targetTable: 'import_container_deposits', lookup: 'serial_id' },
  import_container_preorder: { targetTable: 'import_container_preorders', lookup: 'serial_id' },
  import_container_refund: { targetTable: 'import_container_refund_events', lookup: 'serial_id' },
  import_fx_acquisition: { targetTable: 'import_fx_acquisitions', lookup: 'serial_id' },
  import_preorder_refund: { targetTable: 'import_preorder_refund_events', lookup: 'serial_id' },
  import_sourcing_trip_expense: { targetTable: 'import_sourcing_trips', lookup: 'serial_id' },
  import_inventory_receipt: { targetTable: 'import_inventory_receipts' },
  import_inventory_receipt_reversal: { targetTable: 'import_inventory_receipts' },
  import_late_expense: { targetTable: 'import_late_expense_events' },
  import_partner_capital: { targetTable: 'treasury_transactions' },
  import_partner_payout: { targetTable: 'treasury_transactions' },

  // Contracting
  contracting_ipc: { targetTable: 'contracting_invoices' },
  contracting_subcontract_ipc: { targetTable: 'contracting_invoices' },
  contracting_subcontractor_payment: { targetTable: 'contracting_subcontractor_payments' },

  // Maritime Freight
  maritime_job: { targetTable: 'maritime_jobs' },
  maritime_job_expense: { targetTable: 'maritime_jobs' },
  maritime_carrier_invoice: { targetTable: 'maritime_jobs' },
  maritime_carrier_credit_note: { targetTable: 'maritime_carrier_disputes' },
  maritime_customs_declaration: { targetTable: 'maritime_customs_declarations' },
};

export function resolveJournalSourceTarget(sourceTypeRaw: string): PolymorphicTargetSpec {
  const sourceType = String(sourceTypeRaw || '')
    .trim()
    .toLowerCase();
  if (!sourceType) return { targetTable: null, lookup: 'none' };
  const exact = JOURNAL_SOURCE_TYPE_MAP[sourceType];
  if (exact) return exact;
  if (sourceType.startsWith('pdc_cheque_')) return { targetTable: 'accounting_cheques' };
  if (sourceType.startsWith('cash_drawer_')) return { targetTable: 'treasury_transactions' };
  if (sourceType.startsWith('maritime_container_deposit_')) return { targetTable: 'maritime_containers' };
  if (sourceType.endsWith('_reversal')) {
    const base = sourceType.slice(0, -'_reversal'.length);
    if (base && base !== sourceType) {
      const baseSpec = JOURNAL_SOURCE_TYPE_MAP[base];
      if (baseSpec) return baseSpec;
      if (base.startsWith('pdc_cheque_')) return { targetTable: 'accounting_cheques' };
      if (base.startsWith('cash_drawer_')) return { targetTable: 'treasury_transactions' };
      if (base.startsWith('maritime_container_deposit_')) return { targetTable: 'maritime_containers' };
    }
  }
  throw new TenantPackageError(
    'UNREGISTERED_POLYMORPHIC_TYPE',
    `Unregistered journal_entries.source_type "${sourceTypeRaw}" cannot be safely remapped`,
  );
}

/**
 * Resolves `journal_entry_lines.partner_id` target table from `(partner_type, parent journal source_type)`.
 *
 * Verified per Safeguard #2 against `journal-posting-core.service.ts:466` and
 * `shift-variance-restatement.engine.ts:110,153`:
 * - `partner_type = 'employee'` points to `users.id` when the parent journal is a cashier
 *   custody/variance entry (`cashier_shift_variance`, `cashier_shift_variance_adj`, and their
 *   reversals), and to `hr_employees.id` for all HR payroll / EOS / loan postings.
 */
export function resolveJournalPartnerTable(
  partnerTypeRaw: string | null | undefined,
  parentSourceTypeRaw: string | null | undefined,
): string | null {
  const partnerType = String(partnerTypeRaw || 'none')
    .trim()
    .toLowerCase();
  if (!partnerType || partnerType === 'none') return null;
  if (partnerType === 'customer') return 'customers';
  if (partnerType === 'supplier') return 'suppliers';
  if (partnerType === 'rep') return 'delivery_representatives';
  if (partnerType === 'employee') {
    const src = String(parentSourceTypeRaw || '')
      .trim()
      .toLowerCase();
    if (
      src === 'cashier_shift_variance' ||
      src === 'cashier_shift_variance_adj' ||
      src === 'cashier_shift_variance_reversal' ||
      src === 'cashier_shift_variance_adj_reversal'
    ) {
      return 'users';
    }
    return 'hr_employees';
  }
  throw new TenantPackageError(
    'UNREGISTERED_POLYMORPHIC_TYPE',
    `Unregistered journal_entry_lines.partner_type "${partnerTypeRaw}" cannot be safely remapped`,
  );
}

/**
 * Exhaustive mapping of `reference_type` values used across `treasury_transactions`,
 * `stock_movements`, `customer_ledger`, `supplier_ledger`, and `hr_employee_ledger`.
 */
export const GENERIC_REFERENCE_TYPE_MAP: Record<string, PolymorphicTargetSpec> = {
  sale: { targetTable: 'sales' },
  invoice: { targetTable: 'sales' },
  sale_return: { targetTable: 'return_documents' },
  purchase_return: {
    targetTable: 'purchases',
    note: 'purchase_return stock movements store invoiceId or return_documents.id; falls back cleanly',
  },
  return: { targetTable: 'return_documents' },
  return_document: { targetTable: 'return_documents' },
  purchase: { targetTable: 'purchases' },
  bill: { targetTable: 'purchases' },
  supplier_bill: { targetTable: 'supplier_bills' },
  expense: { targetTable: 'expenses' },
  expense_reversal: { targetTable: 'expenses' },
  customer: { targetTable: 'customers' },
  supplier: { targetTable: 'suppliers' },
  payment: { targetTable: 'customer_payments' },
  customer_payment: { targetTable: 'customer_payments' },
  supplier_payment: { targetTable: 'supplier_payments' },
  cashier_shift: { targetTable: 'cashier_shifts' },
  treasury_transfer: { targetTable: 'treasury_transfers' },
  owner_drawing: { targetTable: 'treasury_owner_drawings' },
  treasury_reconciliation: { targetTable: 'treasury_reconciliations' },
  journal_entry: { targetTable: 'journal_entries' },
  pdc_cheque: { targetTable: 'accounting_cheques' },
  service: { targetTable: 'services' },
  trade_in: { targetTable: 'trade_in_transactions' },
  withholding_tax: { targetTable: 'withholding_tax_transactions' },
  product: { targetTable: 'products' },
  transfer: { targetTable: 'stock_transfers' },
  stock_transfer: { targetTable: 'stock_transfers' },
  stock_count_session: { targetTable: 'stock_count_sessions' },
  stock_count: { targetTable: 'stock_count_sessions' },
  damaged_stock: { targetTable: 'damaged_stock_records' },
  inventory_adjustment: { targetTable: 'products' },
  bin_audit: { targetTable: 'warehouse_bins' },
  bin_reassign: { targetTable: 'warehouse_bins' },
  goods_receipt: { targetTable: 'goods_receipt_notes' },
  food_waste: { targetTable: 'restaurant_food_waste_logs' },
  online_order: { targetTable: 'online_orders' },
  maintenance_ticket: { targetTable: 'maintenance_tickets' },
  maintenance_advance_refund: { targetTable: 'maintenance_tickets' },
  manufacturing_work_order: { targetTable: 'manufacturing_work_orders' },
  manufacturing_unbuild_order: { targetTable: 'manufacturing_unbuild_orders' },
  pharmacy_clinical_service: { targetTable: 'pharmacy_clinical_services' },
  pharmacy_prescription: { targetTable: 'pharmacy_prescriptions' },
  van_collection: { targetTable: 'van_sales_trips' },
  van_trip: { targetTable: 'van_sales_trips' },
  van_sales_trip: { targetTable: 'van_sales_trips' },
  van_field_return: { targetTable: 'van_field_returns' },
  van_late_discount: { targetTable: 'van_late_discounts' },
  van_swap: { targetTable: 'van_damaged_swaps' },
  van_stock_transfers: { targetTable: 'van_stock_transfers' },
  van_field_visits: { targetTable: 'van_field_visits' },
  maritime_job: { targetTable: 'maritime_jobs' },
  contracting_subcontractor_payment: { targetTable: 'contracting_subcontractor_payments' },
  hr_employee_loan: { targetTable: 'hr_employee_loans' },
  hr_employee_loan_repayment: { targetTable: 'hr_employee_ledger' },
  hr_employee_ledger: { targetTable: 'hr_employee_ledger' },
  hr_employee_adjustment: { targetTable: 'hr_employee_adjustments' },
  hr_payroll_payment: { targetTable: 'hr_payroll_runs' },
  hr_payroll_run_item: { targetTable: 'hr_payroll_run_items' },
  hr_payroll_loan_deduction: { targetTable: 'hr_payroll_loan_deduction_allocations' },
  import_broker_advance: { targetTable: 'import_broker_advances', lookup: 'serial_id' },
  import_container_deposit: { targetTable: 'import_container_deposits', lookup: 'serial_id' },
  import_container_preorder: { targetTable: 'import_container_preorders', lookup: 'serial_id' },
  import_container_refund: { targetTable: 'import_container_refund_events', lookup: 'serial_id' },
  import_fx_acquisition: { targetTable: 'import_fx_acquisitions', lookup: 'serial_id' },
  import_preorder_refund: { targetTable: 'import_preorder_refund_events', lookup: 'serial_id' },
  import_inventory_receipt: { targetTable: 'import_inventory_receipts' },
  partner_capital: { targetTable: null, lookup: 'none' },
  partner_payout: { targetTable: null, lookup: 'none' },
  manual: { targetTable: null, lookup: 'none' },
  opening_balance: { targetTable: null, lookup: 'none' },
};

export function resolvePolymorphicReferenceTarget(
  tableName: string,
  refTypeRaw: string | null | undefined,
): PolymorphicTargetSpec {
  const refType = String(refTypeRaw || '')
    .trim()
    .toLowerCase();
  if (!refType) return { targetTable: null, lookup: 'none' };

  // Table-specific overrides where the same `reference_type` means a table-specific partner
  if (tableName === 'supplier_ledger' && refType === 'payment') {
    return { targetTable: 'supplier_payments' };
  }
  if (tableName === 'customer_ledger' && refType === 'payment') {
    return { targetTable: 'customer_payments' };
  }
  if (tableName === 'stock_movements' && refType === 'sale_return') {
    return { targetTable: 'sales' };
  }
  if (tableName === 'withholding_tax_transactions') {
    if (refType === 'sale') return { targetTable: 'sales' };
    if (refType === 'purchase') return { targetTable: 'purchases' };
    if (refType === 'supplier_payment') return { targetTable: 'supplier_payments' };
    if (refType === 'customer_payment') return { targetTable: 'customer_payments' };
    if (refType === 'supplier_bill') return { targetTable: 'supplier_bills' };
    if (refType === 'expense') return { targetTable: 'expenses' };
  }
  if (tableName === 'hr_employee_adjustments') {
    if (refType === 'hr_employee_asset') return { targetTable: 'hr_employee_assets' };
    if (refType === 'van_sales_settlement') return { targetTable: 'van_rep_financial_settlements' };
    if (refType === 'attendance' || refType === 'hr_attendance_exception')
      return { targetTable: 'hr_attendance_exceptions' };
    if (refType === 'manual' || refType === 'payroll') return { targetTable: null, lookup: 'none' };
  }
  if (tableName === 'contracting_ipc_deductions') {
    // source_table holds the actual DB table name (e.g. contracting_subcontractor_backcharges, contracting_payment_holds)
    return { targetTable: refType };
  }

  const found = GENERIC_REFERENCE_TYPE_MAP[refType];
  if (found) return found;

  throw new TenantPackageError(
    'UNREGISTERED_POLYMORPHIC_TYPE',
    `Unregistered ${tableName}.reference_type "${refTypeRaw}" cannot be safely remapped`,
  );
}

/**
 * Settings keys (`settings.key`) whose `settings.value` stores an internal entity ID
 * (either raw numeric string `"12"` or JSON-encoded string `"\"12\""`).
 */
export const SETTINGS_KEY_ID_MAP: Record<string, string> = {
  'activation.primaryBranchId': 'branches',
  primaryBranchId: 'branches',
  'activation.primaryLocationId': 'stock_locations',
  primaryLocationId: 'stock_locations',
  defaultStockLocationId: 'stock_locations',
  currentLocationId: 'stock_locations',
  daily_digest_main_warehouse_id: 'stock_locations',
  daily_digest_shop_location_id: 'stock_locations',
};

/**
 * Rewrites `journal_entries.dedup_key` after `source_id` has been remapped.
 * Formats from `journal-posting-core.service.ts:337-341`:
 *   - `${sourceType}:${sourceId}`
 *   - `${sourceType}:${sourceId}:${postingSequence}` (for `pdc_cheque_*`)
 */
export function rewriteJournalDedupKey(
  dedupKey: string | null | undefined,
  sourceType: string | null | undefined,
  oldSourceId: string | number | null | undefined,
  newSourceId: string | number | null | undefined,
): string | null | undefined {
  if (!dedupKey || oldSourceId == null || newSourceId == null) return dedupKey;
  if (String(oldSourceId) === String(newSourceId)) return dedupKey;
  const srcType = String(sourceType || '').trim();
  const oldStr = String(oldSourceId);
  const newStr = String(newSourceId);
  if (srcType && dedupKey === `${srcType}:${oldStr}`) {
    return `${srcType}:${newStr}`;
  }
  if (srcType && dedupKey.startsWith(`${srcType}:${oldStr}:`)) {
    return `${srcType}:${newStr}${dedupKey.slice(`${srcType}:${oldStr}`.length)}`;
  }
  // Fallback pattern `<prefix>:<oldId>` or `<prefix>:<oldId>:<suffix>`
  const parts = dedupKey.split(':');
  if (parts.length >= 2 && parts[1] === oldStr) {
    parts[1] = newStr;
    return parts.join(':');
  }
  return dedupKey;
}

/**
 * Rewrites `treasury_transactions.request_key` when it embeds a reversed transaction id:
 *   `reverse-tt-${origId}` -> `reverse-tt-${newOrigId}`
 * Required by `TREASURY_GL_RECONCILIATION` and `CASHIER_SHIFTS_RECONCILIATION`.
 */
export function rewriteTreasuryRequestKey(
  requestKey: string | null | undefined,
  treasuryIdMap: Map<string, string> | undefined,
): string | null | undefined {
  if (!requestKey || !treasuryIdMap) return requestKey;
  const match = /^reverse-tt-(\d+)$/.exec(requestKey);
  if (!match) return requestKey;
  const mapped = treasuryIdMap.get(match[1]);
  return mapped ? `reverse-tt-${mapped}` : requestKey;
}

import { Logger } from '@nestjs/common';
import type {
  KyselyPlugin,
  PluginTransformQueryArgs,
  PluginTransformResultArgs,
  QueryResult,
  RootOperationNode,
  UnknownRow,
} from 'kysely';
import { getTenantScopeState } from '../core/tenant/tenant-scope.storage';

/**
 * TenantGuardKyselyPlugin (Core Pack 3 Axis 5).
 *
 * Runtime backstop for tenant isolation: every query that touches a
 * tenant-owned table must carry a tenant_id predicate (WHERE / JOIN ON /
 * HAVING) or, for INSERT, a tenant_id column. The static AST spec
 * (tenant-isolation-ast.spec.ts) ratchets source code; this plugin
 * catches what static analysis cannot see (dynamic builders, raw SQL).
 *
 * Modes (env TENANT_GUARD_MODE):
 *  - 'warn'   (default): log each distinct violation once per process.
 *    Shipping in warn first is deliberate: broad legacy paths (cron,
 *    login, platform) have not all been wrapped in
 *    runWithoutTenantScope yet, and asserting immediately would break
 *    them. Warn output is the inventory for that wrapping work.
 *  - 'assert': throw on violation. Enable per-environment once the warn
 *    inventory is clean.
 *  - 'off':    disabled.
 *
 * Explicit bypass: runWithoutTenantScope(reason, fn) — platform tenant,
 * cron, login/session resolution. A bypass scope silences the plugin
 * for that async context only.
 */

// Tenant-owned tables, generated from database.types.ts interfaces that
// carry tenant_id (291 tables at generation time). Regenerate when the
// schema gains a tenant table; the AST spec keeps source honest meanwhile.
const TENANT_TABLES = new Set(
  [
    'accounting_accounts accounting_cheques accounting_fiscal_periods accounting_fiscal_years accounting_posting_fa',
    'ilures accounting_settings addons ai_chat_messages ai_chat_sessions ai_knowledge_chunks ai_knowledge_sources a',
    'pproval_request_logs approval_requests approval_rules ar_collection_cases ar_collection_logs ar_dunning_levels',
    ' asset_depreciation_logs audit_logs bank_statement_lines bank_statements branches cashier_shifts commercial_su',
    'bscription_lines commercial_subscriptions contracting_boq_items contracting_change_orders contracting_document',
    '_distributions contracting_document_revisions contracting_documents contracting_guarantees contracting_invoice',
    '_items contracting_invoices contracting_material_requisitions contracting_meeting_action_items contracting_mee',
    'ting_minutes contracting_projects contracting_retention_records contracting_rfis contracting_schedule_tasks co',
    'ntracting_site_daily_logs contracting_subcontractor_payments contracting_subcontractors contracting_subcontrac',
    'ts cost_center_allocation_splits cost_center_allocations cost_centers crm_activities crm_deals currency_exchan',
    'ge_rate_history currency_exchange_rates custom_bi_pivot_reports customer_installment_plans customer_installmen',
    'ts customer_ledger customer_loyalty_logs customer_payments customers daily_commercial_rollups daily_financial_',
    'summaries damaged_stock_records delivery_rep_targets delivery_representatives expenses fixed_assets fleet_vehi',
    'cles fmcg_promotions forex_revaluation_lines forex_revaluation_runs goods_receipt_lines goods_receipt_notes he',
    'ld_sale_items held_sales hr_attendance_exceptions hr_attendance_records hr_biometric_devices hr_biometric_raw_',
    'punches hr_compensation_packages hr_departments hr_employee_adjustments hr_employee_assets hr_employee_contact',
    's hr_employee_documents hr_employee_ledger hr_employee_loan_installments hr_employee_loans hr_employees hr_emp',
    'loyment_contracts hr_end_of_service_settlements hr_holidays hr_hr_settings hr_leave_requests hr_leave_types hr',
    '_payroll_item_adjustments hr_payroll_loan_deduction_allocations hr_payroll_run_items hr_payroll_runs import_ac',
    'i_compliance import_approval_requests import_broker_advances import_broker_capitalizations import_broker_expen',
    'ses import_container_deposits import_container_preorders import_container_refund_events import_customs_brokers',
    ' import_customs_tariffs import_documents import_fx_acquisitions import_inventory_lots import_inventory_receipt',
    '_reversals import_inventory_receipts import_late_expense_events import_partner_ledger import_partners import_p',
    'roforma_invoices import_project_partners import_projects import_qc_inspections import_quotations import_reconc',
    'iliation_exceptions import_sale_allocations import_sample_orders import_shipment_items import_shipments import',
    '_sourcing_trips import_suppliers_meta inventory_batches journal_entries journal_entry_lines maintenance_ticket',
    '_parts maintenance_tickets manufacturing_boms manufacturing_unbuild_orders manufacturing_wo_consumptions manuf',
    'acturing_wo_operations manufacturing_work_centers manufacturing_work_orders maritime_agent_settlements maritim',
    'e_cargo_insurances maritime_carrier_api_events maritime_carrier_disputes maritime_carrier_invoices maritime_co',
    'ntainers maritime_customs_declaration_items maritime_customs_declarations maritime_inland_trucking_trips marit',
    'ime_inquiries maritime_job_charges maritime_job_documents maritime_job_milestones maritime_jobs maritime_quota',
    'tion_charges maritime_quotations maritime_rate_cards maritime_rfq_bids maritime_rfqs maritime_warehouse_receip',
    'ts marketplace_webhook_events online_orders operation_executions owner_alert_outbox owner_alert_recipients own',
    'er_alert_settings partner_addresses partner_contacts password_reset_tokens payment_allocations pharmacy_batche',
    's pharmacy_clinical_services pharmacy_drugs pharmacy_prescriptions pharmacy_shortages pos_aggregator_orders po',
    's_audit_events pos_delivery_aggregators pos_kitchen_printers pos_modifier_groups pos_modifier_options price_ch',
    'ange_items price_change_runs price_list_items price_lists pricing_rules product_bin_allocations product_catego',
    'ries product_customer_prices product_location_stock product_offers product_pos_modifiers product_pricing_profi',
    'les product_reviews product_serials product_units products projects purchase_attachments purchase_items purcha',
    'se_landed_costs purchase_order_items purchase_orders purchase_rfq_items purchase_rfq_vendor_bids purchase_rfqs',
    ' purchase_three_way_matches purchases quality_control_points quality_inspections quality_non_conformance_repor',
    'ts quotation_items quotations recruitment_applicants recruitment_job_openings reordering_rules restaurant_86_i',
    'tems restaurant_drive_thru_orders restaurant_food_waste_logs restaurant_manager_comps restaurant_prep_sheet_it',
    'ems restaurant_prep_sheets restaurant_stamp_cards restaurant_table_layouts restaurant_table_ratings restaurant',
    '_table_reservations restaurant_table_service_calls restaurant_table_zones restaurant_tip_pool_distributions re',
    'staurant_tip_pools restaurant_upsell_rules return_documents return_items sale_inventory_batch_allocations sale',
    '_items sale_line_stock_allocations sale_payments sale_pharmacy_batch_allocations sales sales_order_items sales',
    '_orders services sessions settings settlement_allocations shipping_lines shipping_ports stock_count_items stoc',
    'k_count_sessions stock_locations stock_movements stock_transfer_items stock_transfers storefront_abandoned_car',
    'ts storefront_coupons storefront_delivery_zones storefront_media style_code_counters supplier_bill_lines suppl',
    'ier_bills supplier_ledger supplier_payment_schedule_logs supplier_payment_schedules supplier_payments supplier',
    's tamper_audit_logs tenant_document_sequences tenant_feature_overrides tenant_subscription_payments tenant_subscriptions tenant_tax_sett',
    'ings trade_in_transactions treasury_transactions treasury_transfers trial_signups user_branches user_mfa users',
    ' van_damaged_swaps van_field_returns van_load_requisitions van_rep_financial_settlements van_rep_live_breadcru',
    'mbs van_sales_trips van_store_visits van_trade_marketing_surveys van_trip_expenses van_trip_packaging_movement',
    's warehouse_bins warehouse_package_items warehouse_packages withholding_tax_transactions zatca_egs_units zatca',
    '_transmission_logs',
  ]
    .join(' ')
    .split(' ')
    .filter(Boolean),
);

export type TenantGuardMode = 'off' | 'warn' | 'assert';

export function resolveTenantGuardMode(raw: unknown = process.env.TENANT_GUARD_MODE): TenantGuardMode {
  const value = String(raw || 'warn')
    .trim()
    .toLowerCase();
  if (value === 'assert' || value === 'off') return value;
  return 'warn';
}

interface Violation {
  kind: string;
  table: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Collect table names + whether a tenant_id reference appears in predicate subtrees. */
function inspectNode(root: unknown): {
  tables: string[];
  hasTenantPredicate: boolean;
  insertColumns: string[];
  rawSql: string;
} {
  const tables: string[] = [];
  const insertColumns: string[] = [];
  let hasTenantPredicate = false;
  let rawSql = '';

  const visit = (node: unknown, inPredicate: boolean): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, inPredicate);
      return;
    }
    if (!isRecord(node)) return;
    const kind = typeof node.kind === 'string' ? node.kind : '';

    if (kind === 'TableNode' && isRecord(node.table) && isRecord(node.table.identifier)) {
      const name = node.table.identifier.name;
      if (typeof name === 'string') tables.push(name);
    }
    if (kind === 'RawNode' && Array.isArray(node.sqlFragments)) {
      rawSql += node.sqlFragments.filter((f) => typeof f === 'string').join(' ') + ' ';
    }
    if (inPredicate && kind === 'IdentifierNode' && node.name === 'tenant_id') {
      hasTenantPredicate = true;
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'columns' && kind === 'InsertQueryNode' && Array.isArray(value)) {
        for (const col of value) {
          if (isRecord(col) && isRecord(col.column) && typeof col.column.name === 'string') {
            insertColumns.push(col.column.name);
          }
        }
        continue;
      }
      const childInPredicate =
        inPredicate || key === 'where' || key === 'having' || (kind === 'JoinNode' && key === 'on');
      visit(value, childInPredicate);
    }
  };

  visit(root, false);
  return { tables, hasTenantPredicate, insertColumns, rawSql };
}

export function findTenantGuardViolations(node: RootOperationNode): Violation[] {
  const { tables, hasTenantPredicate, insertColumns, rawSql } = inspectNode(node);
  const kind = (node as { kind?: string }).kind || 'UnknownNode';
  const violations: Violation[] = [];

  const touched = new Set(tables.filter((t) => TENANT_TABLES.has(t)));
  // Raw SQL: table names appear only inside fragments.
  if (rawSql) {
    for (const table of TENANT_TABLES) {
      if (new RegExp(`\\b${table}\\b`).test(rawSql)) touched.add(table);
    }
    if (/tenant_id/.test(rawSql)) return [];
  }
  if (!touched.size) return [];

  if (kind === 'InsertQueryNode') {
    if (!insertColumns.includes('tenant_id')) {
      for (const table of touched) violations.push({ kind, table });
    }
    return violations;
  }
  if (!hasTenantPredicate) {
    for (const table of touched) violations.push({ kind, table });
  }
  return violations;
}

export class TenantGuardKyselyPlugin implements KyselyPlugin {
  private readonly logger = new Logger(TenantGuardKyselyPlugin.name);
  private readonly warned = new Set<string>();

  constructor(private readonly mode: TenantGuardMode = resolveTenantGuardMode()) {}

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    if (this.mode === 'off') return args.node;
    if (getTenantScopeState()?.bypassReason) return args.node;
    const violations = findTenantGuardViolations(args.node);
    for (const violation of violations) {
      const key = `${violation.kind}:${violation.table}`;
      if (this.mode === 'assert') {
        throw new Error(
          `TenantGuard: ${violation.kind} on tenant table "${violation.table}" without a tenant_id predicate. ` +
            'Add the tenant filter, or wrap legitimately cross-tenant work in runWithoutTenantScope(reason, fn).',
        );
      }
      if (!this.warned.has(key)) {
        this.warned.add(key);
        this.logger.warn(
          `TenantGuard(warn): ${violation.kind} on tenant table "${violation.table}" without a tenant_id predicate`,
        );
      }
    }
    return args.node;
  }

  async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return args.result;
  }
}

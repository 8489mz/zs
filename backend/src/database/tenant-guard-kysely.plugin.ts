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
 *  - 'assert': throw on violation. Prompt 2 (2026-12-20 closure) made
 *    the codebase assert-ready: every tenant table in a JOIN needs its
 *    own tenant_id filter/onRef, raw SQL is matched in table context
 *    only (to_regclass probes and short aliases are not table touches),
 *    all-tenant scheduler/bootstrap fetches are wrapped in
 *    runWithoutTenantScope with per-tenant work tenant_id-bound, and
 *    ci-fast runs the readiness specs under assert as a permanent gate.
 *    The production flip stays a separate sequential deploy step.
 *  - 'off':    disabled.
 *
 * Explicit bypass: runWithoutTenantScope(reason, fn) — platform tenant,
 * cron, login/session resolution. A bypass scope silences the plugin
 * for that async context only.
 */

// Tenant-owned tables, generated from database.types.ts interfaces that
// carry tenant_id (297 tables at generation time). Regenerate when the
// schema gains a tenant table; tenant-guard-tables.spec.ts pins this set
// to an exact match with database.types.ts (zero fragments, zero drift).
// One literal per table: never re-pack into chunked strings joined with a
// separator — the chunks split table names mid-word and join(' ') turned
// 57 real tables (sale_items, suppliers, ...) into unmatchable fragments.
export const TENANT_TABLES: ReadonlySet<string> = new Set([
  'accounting_accounts',
  'accounting_cheques',
  'accounting_fiscal_periods',
  'accounting_fiscal_years',
  'accounting_posting_failures',
  'accounting_settings',
  'addons',
  'ai_chat_messages',
  'ai_chat_sessions',
  'ai_knowledge_chunks',
  'ai_knowledge_sources',
  'approval_request_logs',
  'approval_requests',
  'approval_rules',
  'ar_collection_cases',
  'ar_collection_logs',
  'ar_dunning_levels',
  'asset_depreciation_logs',
  'audit_logs',
  'bank_statement_lines',
  'bank_statements',
  'branches',
  'cashier_shifts',
  'commercial_subscription_lines',
  'commercial_subscriptions',
  'contracting_boq_items',
  'contracting_change_orders',
  'contracting_document_distributions',
  'contracting_document_revisions',
  'contracting_documents',
  'contracting_guarantees',
  'contracting_invoice_items',
  'contracting_invoices',
  'contracting_material_requisitions',
  'contracting_meeting_action_items',
  'contracting_meeting_minutes',
  'contracting_projects',
  'contracting_retention_records',
  'contracting_rfis',
  'contracting_schedule_tasks',
  'contracting_site_daily_logs',
  'contracting_subcontractor_payments',
  'contracting_subcontractors',
  'contracting_subcontracts',
  'cost_center_allocation_splits',
  'cost_center_allocations',
  'cost_centers',
  'crm_activities',
  'crm_deals',
  'currency_exchange_rate_history',
  'currency_exchange_rates',
  'custom_bi_pivot_reports',
  'customer_installment_plans',
  'customer_installments',
  'customer_ledger',
  'customer_loyalty_logs',
  'customer_payments',
  'customers',
  'daily_commercial_rollups',
  'daily_financial_summaries',
  'damaged_stock_records',
  'delivery_rep_targets',
  'delivery_representatives',
  'expenses',
  'fixed_assets',
  'fleet_vehicles',
  'fmcg_promotions',
  'forex_revaluation_lines',
  'forex_revaluation_runs',
  'goods_receipt_lines',
  'goods_receipt_notes',
  'held_sale_items',
  'held_sales',
  'hr_attendance_exceptions',
  'hr_attendance_records',
  'hr_biometric_devices',
  'hr_biometric_raw_punches',
  'hr_compensation_packages',
  'hr_departments',
  'hr_employee_adjustments',
  'hr_employee_assets',
  'hr_employee_contacts',
  'hr_employee_documents',
  'hr_employee_ledger',
  'hr_employee_loan_installments',
  'hr_employee_loans',
  'hr_employees',
  'hr_employment_contracts',
  'hr_end_of_service_settlements',
  'hr_holidays',
  'hr_hr_settings',
  'hr_job_titles',
  'hr_leave_requests',
  'hr_leave_types',
  'hr_payroll_item_adjustments',
  'hr_payroll_loan_deduction_allocations',
  'hr_payroll_run_items',
  'hr_payroll_runs',
  'hr_positions',
  'import_aci_compliance',
  'import_approval_requests',
  'import_broker_advances',
  'import_broker_capitalizations',
  'import_broker_expenses',
  'import_container_deposits',
  'import_container_preorders',
  'import_container_refund_events',
  'import_customs_brokers',
  'import_customs_tariffs',
  'import_documents',
  'import_fx_acquisitions',
  'import_inventory_lots',
  'import_inventory_receipt_reversals',
  'import_inventory_receipts',
  'import_late_expense_events',
  'import_partner_ledger',
  'import_partner_project_payouts',
  'import_partners',
  'import_preorder_refund_events',
  'import_proforma_invoices',
  'import_project_partners',
  'import_projects',
  'import_qc_inspections',
  'import_quotations',
  'import_reconciliation_exceptions',
  'import_sale_allocations',
  'import_sample_orders',
  'import_shipment_items',
  'import_shipments',
  'import_sourcing_trips',
  'import_suppliers_meta',
  'inventory_batches',
  'journal_entries',
  'journal_entry_lines',
  'maintenance_ticket_parts',
  'maintenance_tickets',
  'manufacturing_bom_lines',
  'manufacturing_boms',
  'manufacturing_unbuild_orders',
  'manufacturing_wo_consumptions',
  'manufacturing_wo_operations',
  'manufacturing_work_centers',
  'manufacturing_work_orders',
  'maritime_agent_settlements',
  'maritime_cargo_insurances',
  'maritime_carrier_api_events',
  'maritime_carrier_disputes',
  'maritime_carrier_invoices',
  'maritime_containers',
  'maritime_customs_declaration_items',
  'maritime_customs_declarations',
  'maritime_inland_trucking_trips',
  'maritime_inquiries',
  'maritime_job_charges',
  'maritime_job_documents',
  'maritime_job_milestones',
  'maritime_jobs',
  'maritime_quotation_charges',
  'maritime_quotations',
  'maritime_rate_cards',
  'maritime_rfq_bids',
  'maritime_rfqs',
  'maritime_warehouse_receipts',
  'marketplace_webhook_events',
  'online_orders',
  'operation_executions',
  'owner_alert_outbox',
  'owner_alert_recipients',
  'owner_alert_settings',
  'partner_addresses',
  'partner_contacts',
  'password_reset_tokens',
  'payment_allocations',
  'pharmacy_batches',
  'pharmacy_clinical_services',
  'pharmacy_drugs',
  'pharmacy_prescriptions',
  'pharmacy_shortages',
  'pos_aggregator_orders',
  'pos_audit_events',
  'pos_delivery_aggregators',
  'pos_kitchen_printers',
  'pos_modifier_groups',
  'pos_modifier_options',
  'price_change_items',
  'price_change_runs',
  'price_list_items',
  'price_lists',
  'pricing_rules',
  'product_bin_allocations',
  'product_categories',
  'product_customer_prices',
  'product_location_stock',
  'product_offers',
  'product_pos_modifiers',
  'product_pricing_profiles',
  'product_reviews',
  'product_serials',
  'product_units',
  'products',
  'projects',
  'purchase_attachments',
  'purchase_items',
  'purchase_landed_costs',
  'purchase_order_items',
  'purchase_orders',
  'purchase_rfq_items',
  'purchase_rfq_vendor_bids',
  'purchase_rfqs',
  'purchase_three_way_matches',
  'purchases',
  'quality_control_points',
  'quality_inspections',
  'quality_non_conformance_reports',
  'quotation_items',
  'quotations',
  'recruitment_applicants',
  'recruitment_job_openings',
  'reordering_rules',
  'restaurant_86_items',
  'restaurant_drive_thru_orders',
  'restaurant_food_waste_logs',
  'restaurant_manager_comps',
  'restaurant_prep_sheet_items',
  'restaurant_prep_sheets',
  'restaurant_stamp_cards',
  'restaurant_table_layouts',
  'restaurant_table_ratings',
  'restaurant_table_reservations',
  'restaurant_table_service_calls',
  'restaurant_table_zones',
  'restaurant_tip_pool_distributions',
  'restaurant_tip_pools',
  'restaurant_upsell_rules',
  'return_documents',
  'return_items',
  'sale_inventory_batch_allocations',
  'sale_items',
  'sale_line_stock_allocations',
  'sale_payments',
  'sale_pharmacy_batch_allocations',
  'sales',
  'sales_order_items',
  'sales_orders',
  'services',
  'sessions',
  'settings',
  'settlement_allocations',
  'shipping_lines',
  'shipping_ports',
  'stock_count_items',
  'stock_count_sessions',
  'stock_locations',
  'stock_movements',
  'stock_transfer_items',
  'stock_transfers',
  'storefront_abandoned_carts',
  'storefront_coupons',
  'storefront_delivery_zones',
  'storefront_media',
  'style_code_counters',
  'supplier_bill_lines',
  'supplier_bills',
  'supplier_ledger',
  'supplier_payment_schedule_logs',
  'supplier_payment_schedules',
  'supplier_payments',
  'suppliers',
  'tamper_audit_logs',
  'tenant_document_sequences',
  'tenant_feature_overrides',
  'tenant_subscription_payments',
  'tenant_subscriptions',
  'tenant_tax_settings',
  'trade_in_transactions',
  'treasury_transactions',
  'treasury_transfers',
  'trial_signups',
  'user_branches',
  'user_mfa',
  'users',
  'van_damaged_swaps',
  'van_field_returns',
  'van_field_visits',
  'van_load_requisitions',
  'van_rep_financial_settlements',
  'van_rep_live_breadcrumbs',
  'van_sales_trips',
  'van_store_visits',
  'van_trade_marketing_surveys',
  'van_trip_expenses',
  'van_trip_packaging_movements',
  'warehouse_bins',
  'warehouse_package_items',
  'warehouse_packages',
  'withholding_tax_transactions',
  'zatca_egs_units',
  'zatca_transmission_logs',
]);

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

function nodeKind(node: unknown): string {
  return isRecord(node) && typeof node.kind === 'string' ? node.kind : '';
}

function tableNodeName(node: unknown): string | null {
  if (!isRecord(node) || !isRecord(node.table) || !isRecord(node.table.identifier)) return null;
  const name = node.table.identifier.name;
  return typeof name === 'string' ? name : null;
}

interface TableOccurrence {
  table: string;
  alias: string;
}

interface QueryScope {
  occurrences: TableOccurrence[];
  /** Qualifiers (alias or unaliased table name) carrying a tenant_id predicate. */
  qualified: Set<string>;
  /** An unqualified tenant_id predicate appeared. */
  unqualified: boolean;
  insertColumns: string[];
  insertTable: string | null;
}

function emptyScope(): QueryScope {
  return { occurrences: [], qualified: new Set(), unqualified: false, insertColumns: [], insertTable: null };
}

/**
 * Evaluate one query scope: EVERY tenant-table occurrence needs its own
 * tenant_id predicate (qualified by its alias, or unqualified only when
 * the scope holds exactly one tenant table — with two or more the
 * reference is ambiguous and scopes neither). INSERT target instead
 * needs a tenant_id column.
 */
function evaluateScope(scope: QueryScope, kind: string, violations: Violation[]): void {
  const tenantOccurrences = scope.occurrences.filter((o) => TENANT_TABLES.has(o.table));
  for (const occurrence of tenantOccurrences) {
    const scoped =
      scope.qualified.has(occurrence.alias) ||
      (scope.unqualified && tenantOccurrences.length === 1) ||
      (occurrence.table === scope.insertTable && scope.insertColumns.includes('tenant_id'));
    if (!scoped && !violations.some((v) => v.kind === kind && v.table === occurrence.table)) {
      violations.push({ kind, table: occurrence.table });
    }
  }
}

// ---------------------------------------------------------------------------
// Raw SQL analysis: table-context only.
//
// A tenant table counts as touched only where SQL grammar puts a table
// (FROM / JOIN / INTO / UPDATE / DELETE FROM / USING / comma-join), never
// from a string literal (to_regclass('public.van_field_returns') is a
// metadata probe, not a read), a column name, or a short alias (po).
// A tenant_id reference scopes only inside a predicate segment
// (WHERE / HAVING / JOIN ON); one in the SELECT list scopes nothing.
// ---------------------------------------------------------------------------

const RAW_KEYWORDS = new Set([
  'all',
  'and',
  'as',
  'asc',
  'between',
  'case',
  'cast',
  'conflict',
  'constraint',
  'cross',
  'default',
  'desc',
  'distinct',
  'do',
  'else',
  'end',
  'except',
  'exists',
  'fetch',
  'first',
  'for',
  'full',
  'group',
  'having',
  'in',
  'inner',
  'intersect',
  'is',
  'join',
  'last',
  'lateral',
  'left',
  'limit',
  'not',
  'nothing',
  'null',
  'nulls',
  'offset',
  'on',
  'only',
  'or',
  'order',
  'outer',
  'over',
  'partition',
  'primary',
  'references',
  'returning',
  'right',
  'select',
  'set',
  'then',
  'union',
  'using',
  'values',
  'when',
  'where',
  'window',
  'with',
]);

interface RawAnalysis {
  scope: QueryScope;
  /** tenant_id refs anywhere (for table-less predicate fragments). */
  anyQualified: Set<string>;
  anyUnqualified: boolean;
}

function stripRawSql(sqlText: string): string {
  return sqlText
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\$[a-zA-Z_][a-zA-Z0-9_]*\$[\s\S]*?\$[a-zA-Z_][a-zA-Z0-9_]*\$/g, ' ? ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ? ')
    .replace(/'(?:[^']|'')*'/g, ' ? ')
    .replace(/"([^"]+)"/g, '$1');
}

function analyzeRawSql(sqlText: string): RawAnalysis {
  const tokens =
    stripRawSql(sqlText)
      .toLowerCase()
      .match(/[a-z_][a-z0-9_$]*|[(),.;]|\?/g) ?? [];
  const scope = emptyScope();
  const anyQualified = new Set<string>();
  let anyUnqualified = false;

  let depth = 0;
  // Predicate segment (WHERE/HAVING/ON) and the paren depth it started at.
  let predicateDepth: number | null = null;
  // FROM-clause comma-join tracking.
  let fromDepth: number | null = null;
  let expectTable = false;
  let expectInsertColumnsFor: string | null = null;

  const clauseEnd = new Set([
    'group',
    'order',
    'limit',
    'offset',
    'returning',
    'union',
    'intersect',
    'except',
    'window',
    'fetch',
    'having',
    'for',
    'values',
    'set',
  ]);

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    if (token === '(') {
      depth += 1;
      if (expectTable) expectTable = false; // subquery: inner FROMs are parsed as they come
      if (expectInsertColumnsFor) {
        // INSERT INTO t (a, tenant_id, ...) — capture the column list.
        let j = i + 1;
        let innerDepth = 1;
        while (j < tokens.length && innerDepth > 0) {
          if (tokens[j] === '(') innerDepth += 1;
          else if (tokens[j] === ')') innerDepth -= 1;
          else if (innerDepth === 1 && /^[a-z_]/.test(tokens[j])) scope.insertColumns.push(tokens[j]);
          j += 1;
        }
        expectInsertColumnsFor = null;
      }
      continue;
    }
    if (token === ')') {
      depth = Math.max(0, depth - 1);
      if (predicateDepth !== null && depth < predicateDepth) predicateDepth = null;
      if (fromDepth !== null && depth < fromDepth) fromDepth = null;
      continue;
    }
    if (token === ';') {
      predicateDepth = null;
      fromDepth = null;
      expectTable = false;
      continue;
    }
    if (token === ',') {
      if (fromDepth !== null && depth === fromDepth && predicateDepth === null) expectTable = true;
      continue;
    }
    if (token === '.' || token === '?') continue;

    // tenant_id references (qualified ident.tenant_id / unqualified).
    if (token === 'tenant_id' && next !== '.') {
      const qualifier = prev === '.' ? tokens[i - 2] : undefined;
      if (qualifier && /^[a-z_]/.test(qualifier)) {
        anyQualified.add(qualifier);
        if (predicateDepth !== null) scope.qualified.add(qualifier);
      } else if (prev !== 'as') {
        anyUnqualified = true;
        if (predicateDepth !== null) scope.unqualified = true;
      }
      continue;
    }

    if (token === 'where' || token === 'having' || token === 'on') {
      predicateDepth = depth;
      if (token === 'where' && fromDepth !== null && depth <= fromDepth) fromDepth = null;
      continue;
    }
    if (clauseEnd.has(token) && predicateDepth !== null && depth <= predicateDepth) {
      predicateDepth = null;
    }
    if (
      (token === 'group' ||
        token === 'order' ||
        token === 'limit' ||
        token === 'offset' ||
        token === 'union' ||
        token === 'intersect' ||
        token === 'except' ||
        token === 'returning' ||
        token === 'window' ||
        token === 'fetch' ||
        token === 'for' ||
        token === 'values' ||
        token === 'set' ||
        token === 'having') &&
      fromDepth !== null &&
      depth <= fromDepth
    ) {
      fromDepth = null;
    }

    const isTableIntroducer =
      token === 'from' ||
      token === 'join' ||
      token === 'into' ||
      token === 'using' ||
      // UPDATE introduces its target only at a statement/CTE start, never
      // in FOR UPDATE or ON CONFLICT DO UPDATE SET.
      (token === 'update' && (prev === undefined || prev === ';' || prev === '(' || prev === ')'));
    if (isTableIntroducer) {
      expectTable = true;
      predicateDepth = null;
      if (token === 'from') fromDepth = depth;
      if (token === 'join') fromDepth = depth;
      continue;
    }

    if (expectTable) {
      if (token === 'lateral' || token === 'only') continue;
      if (RAW_KEYWORDS.has(token)) {
        expectTable = false;
        continue;
      }
      // Schema-qualified: public.sales -> sales.
      let table = token;
      let cursor = i;
      if (next === '.' && tokens[i + 2] && /^[a-z_]/.test(tokens[i + 2])) {
        table = tokens[i + 2];
        cursor = i + 2;
      }
      // Alias: AS name, or a bare non-keyword identifier.
      let alias = table;
      const after = tokens[cursor + 1];
      if (after === 'as' && tokens[cursor + 2] && !RAW_KEYWORDS.has(tokens[cursor + 2])) {
        alias = tokens[cursor + 2];
        i = cursor + 2;
      } else if (after && /^[a-z_]/.test(after) && !RAW_KEYWORDS.has(after)) {
        alias = after;
        i = cursor + 1;
      } else {
        i = cursor;
      }
      scope.occurrences.push({ table, alias });
      if (prev === 'into' || tokens[i - 1] === 'into') {
        scope.insertTable = table;
        expectInsertColumnsFor = table;
      }
      expectTable = false;
      continue;
    }
  }

  return { scope, anyQualified, anyUnqualified };
}

/** Reconstruct raw SQL, inlining nested raw/reference/identifier params. */
function rawNodeSql(node: Record<string, unknown>, violations: Violation[]): string {
  const fragments = Array.isArray(node.sqlFragments) ? node.sqlFragments : [];
  const parameters = Array.isArray(node.parameters) ? node.parameters : [];
  let text = '';
  for (let i = 0; i < fragments.length; i += 1) {
    text += typeof fragments[i] === 'string' ? fragments[i] : '';
    const param = parameters[i];
    if (param === undefined) continue;
    const kind = nodeKind(param);
    if (kind === 'RawNode' && isRecord(param)) {
      text += ` ${rawNodeSql(param, violations)} `;
    } else if (kind === 'ReferenceNode' && isRecord(param)) {
      const qualifier = isRecord(param.table) ? tableNodeName(param.table) : null;
      const column =
        isRecord(param.column) && isRecord(param.column.column) ? String(param.column.column.name ?? '') : '';
      text += ` ${qualifier ? `${qualifier}.` : ''}${column} `;
    } else if (kind === 'TableNode') {
      text += ` ${tableNodeName(param) ?? '?'} `;
    } else if (kind === 'IdentifierNode' && isRecord(param)) {
      text += ` ${String(param.name ?? '?')} `;
    } else if (kind === 'ColumnNode' && isRecord(param) && isRecord(param.column)) {
      text += ` ${String(param.column.name ?? '?')} `;
    } else if (kind.endsWith('QueryNode')) {
      analyzeNode(param, violations);
      text += ' (?) ';
    } else {
      text += ' ? ';
    }
  }
  return text;
}

const QUERY_KINDS = new Set([
  'SelectQueryNode',
  'InsertQueryNode',
  'UpdateQueryNode',
  'DeleteQueryNode',
  'MergeQueryNode',
]);
const DDL_KINDS = /^(Create|Drop|Alter)/;

/**
 * Analyse one operation node. Nested query nodes (subqueries, CTE bodies)
 * form their own scope: an outer tenant_id predicate never scopes an
 * inner tenant table, and vice versa.
 */
function analyzeNode(node: unknown, violations: Violation[]): void {
  const kind = nodeKind(node);
  if (!isRecord(node) || DDL_KINDS.test(kind)) return;

  if (kind === 'RawNode') {
    const { scope } = analyzeRawSql(rawNodeSql(node, violations));
    evaluateScope(scope, 'RawNode', violations);
    return;
  }
  if (!QUERY_KINDS.has(kind)) {
    // Wrapper nodes (e.g. a lone WithNode): recurse to find query nodes.
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach((item) => analyzeNode(item, violations));
      else if (isRecord(value)) analyzeNode(value, violations);
    }
    return;
  }

  const scope = emptyScope();
  if (kind === 'InsertQueryNode') {
    scope.insertTable = tableNodeName(node.into);
    if (Array.isArray(node.columns)) {
      for (const col of node.columns) {
        if (isRecord(col) && isRecord(col.column) && typeof col.column.name === 'string') {
          scope.insertColumns.push(col.column.name);
        }
      }
    }
  }

  const visit = (value: unknown, inPredicate: boolean, aliasHint?: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, inPredicate));
      return;
    }
    if (!isRecord(value)) return;
    const childKind = nodeKind(value);

    if (QUERY_KINDS.has(childKind) || DDL_KINDS.test(childKind)) {
      analyzeNode(value, violations);
      return;
    }
    if (childKind === 'RawNode') {
      const raw = analyzeRawSql(rawNodeSql(value, violations));
      if (raw.scope.occurrences.length === 0) {
        // Table-less fragment: a predicate fragment scopes this query.
        if (inPredicate) {
          raw.anyQualified.forEach((q) => scope.qualified.add(q));
          if (raw.anyUnqualified) scope.unqualified = true;
        }
      } else {
        evaluateScope(raw.scope, 'RawNode', violations);
      }
      return;
    }
    if (childKind === 'AliasNode') {
      const alias = isRecord(value.alias) && typeof value.alias.name === 'string' ? value.alias.name : undefined;
      visit(value.node, inPredicate, alias);
      return;
    }
    if (childKind === 'TableNode') {
      const table = tableNodeName(value);
      if (table) scope.occurrences.push({ table, alias: aliasHint ?? table });
      return;
    }
    if (childKind === 'ReferenceNode') {
      const column = isRecord(value.column) && isRecord(value.column.column) ? value.column.column.name : undefined;
      if (inPredicate && column === 'tenant_id') {
        const qualifier = isRecord(value.table) ? tableNodeName(value.table) : null;
        if (qualifier) scope.qualified.add(qualifier);
        else scope.unqualified = true;
      }
      return;
    }
    if (inPredicate && childKind === 'IdentifierNode' && value.name === 'tenant_id') {
      scope.unqualified = true;
      return;
    }

    for (const [key, child] of Object.entries(value)) {
      if (kind === 'InsertQueryNode' && key === 'columns') continue;
      const childInPredicate =
        inPredicate || key === 'where' || key === 'having' || (childKind === 'JoinNode' && key === 'on');
      visit(child, childInPredicate);
    }
  };

  for (const [key, child] of Object.entries(node)) {
    if (kind === 'InsertQueryNode' && key === 'columns') continue;
    visit(child, key === 'where' || key === 'having');
  }
  evaluateScope(scope, kind, violations);
}

export function findTenantGuardViolations(node: RootOperationNode): Violation[] {
  const violations: Violation[] = [];
  analyzeNode(node, violations);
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

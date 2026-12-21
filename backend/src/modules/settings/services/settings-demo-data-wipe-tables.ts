import { sql } from '../../../database/kysely';
import { deleteTenantBatchRows } from '../../../common/utils/batch-ledger-writer';

/*
 * Factory-reset delete list (INV-TENANT-WIPE-FK-CLOSURE).
 *
 * Extracted from SettingsDemoDataService so the service file stays under
 * its file-size baseline: the list is long because every operational
 * table that holds a foreign key WITHOUT a delete rule (NO ACTION) or
 * with RESTRICT to a wiped parent must be deleted here, in
 * child-before-parent order, or a single row in any of them aborts the
 * whole wipe transaction with a Postgres FK violation (23503) and the
 * API answers a generic 500. The function is pure: it only runs deletes
 * on the caller's transaction handle, so it is safe to call from
 * wipeTenantData and wipeAllData.
 */
/**
 * Axis 5: optional wipe deletes run under a SAVEPOINT, never a bare
 * catch. Inside a Postgres transaction a failed statement aborts the
 * whole transaction; catching it in JS does not revive it — every
 * later statement fails with "current transaction is aborted" and
 * COMMIT silently becomes ROLLBACK, so a wipe could report success
 * while deleting nothing (or only what ran before the first failure).
 * ROLLBACK TO SAVEPOINT restores the transaction so the remaining
 * deletes really execute; a later hard failure still aborts loudly.
 */
let wipeSavepointSeq = 0;
export async function withWipeSavepoint(trx: any, fn: () => Promise<void>): Promise<void> {
  const name = `wipe_sp_${++wipeSavepointSeq}`;
  await sql`SAVEPOINT ${sql.id(name)}`.execute(trx);
  try {
    await fn();
    await sql`RELEASE SAVEPOINT ${sql.id(name)}`.execute(trx);
  } catch {
    await sql`ROLLBACK TO SAVEPOINT ${sql.id(name)}`.execute(trx);
    await sql`RELEASE SAVEPOINT ${sql.id(name)}`.execute(trx);
  }
}

/*
 * Setup/platform tables a factory reset preserves. Every other
 * tenant_id table is operational data and is swept dynamically
 * below, so a table added after this list was written can neither
 * block the wipe with an FK violation nor survive it stale
 * (INV-TENANT-WIPE-ASSERT-CLOSURE). The explicit ordered list that
 * follows remains as the documented child-before-parent order for
 * the core tables; after the sweep those deletes are no-ops.
 */
const WIPE_PRESERVED_TABLES = new Set([
  'accounting_accounts',
  'accounting_fiscal_periods',
  'accounting_fiscal_years',
  'accounting_settings',
  'addons',
  'ai_knowledge_chunks',
  'ai_knowledge_sources',
  'approval_rules',
  'audit_logs',
  'branches',
  'cost_centers',
  'currency_exchange_rates',
  'custom_bi_pivot_reports',
  'hr_biometric_devices',
  'hr_hr_settings',
  'manufacturing_work_centers',
  'owner_alert_recipients',
  'owner_alert_settings',
  'password_reset_tokens',
  'pos_delivery_aggregators',
  'pos_kitchen_printers',
  'pos_modifier_groups',
  'pos_modifier_options',
  'price_lists',
  'restaurant_table_layouts',
  'restaurant_table_zones',
  'sessions',
  'settings',
  'shipping_lines',
  'shipping_ports',
  'stock_locations',
  'storefront_coupons',
  'storefront_media',
  'tamper_audit_logs',
  'tenant_feature_overrides',
  'tenant_subscription_payments',
  'tenant_subscriptions',
  'tenant_tax_settings',
  'trial_signups',
  'user_branches',
  'user_mfa',
  'users',
  'warehouse_bins',
  'zatca_egs_units',
]);

async function sweepOperationalTenantTables(trx: any, tenantId: string): Promise<void> {
  const discovered = await sql<{ table_name: string }>`
    SELECT DISTINCT table_name
    FROM information_schema.columns
    WHERE column_name = 'tenant_id' AND table_schema = 'public'
  `.execute(trx);
  let tables = discovered.rows.map((r) => r.table_name).filter((t) => !WIPE_PRESERVED_TABLES.has(t));
  let progress = true;
  while (tables.length > 0 && progress) {
    progress = false;
    const blocked: string[] = [];
    for (const table of tables) {
      const name = `wipe_sweep_${++wipeSavepointSeq}`;
      await sql`SAVEPOINT ${sql.id(name)}`.execute(trx);
      try {
        await sql`DELETE FROM ${sql.table(table)} WHERE tenant_id = ${tenantId}`.execute(trx);
        await sql`RELEASE SAVEPOINT ${sql.id(name)}`.execute(trx);
        progress = true;
      } catch (e: any) {
        await sql`ROLLBACK TO SAVEPOINT ${sql.id(name)}`.execute(trx);
        await sql`RELEASE SAVEPOINT ${sql.id(name)}`.execute(trx);
        const code = e.code || e.cause?.code || e.originalError?.code;
        if (code === '23503' || code === '23001' || code === '23514') {
          blocked.push(table);
        } else if (code !== '42P01') {
          throw new Error(`tenant wipe failed deleting ${table}: ${String(e?.message || e)}`);
        }
      }
    }
    tables = blocked;
  }
  if (tables.length > 0) {
    throw new Error(`tenant wipe blocked by foreign keys in: ${tables.join(', ')}`);
  }
}

export async function executeWipeTables(trx: any, tenantId: string, preservedUserId: any): Promise<void> {
  // INV-CORE6-HISTORY-DELETE-IMMUTABILITY: history tables
  // (stock_movements, journals, ledgers, treasury) refuse DELETE
  // unless this transaction explicitly opts in. Set it here, at the
  // single choke point both wipe paths share, so no caller can
  // forget it (wipeTenantData did: wipe-data answered 500 on the
  // stock_movements delete). SET LOCAL dies with the transaction.
  await sql`SET LOCAL app.allow_demo_wipe = 'on'`.execute(trx);
  await sql`SELECT set_config('app.allow_tenant_reset_delete', 'on', true)`.execute(trx);
  await sweepOperationalTenantTables(trx, tenantId);
  // 0. Child rows that block the earliest deletes (INV-TENANT-WIPE-FK-CLOSURE):
  // instalment interest blocks plans/installments/journals, supplier links
  // block suppliers, marketplace settlements block journals, partner payouts
  // block treasury transactions / partners / projects, preorder refunds block
  // preorders, container preorders block customers/products, proformas block
  // suppliers, field returns block sales/customers/reps. Every one of them
  // holds a foreign key WITHOUT a delete rule (NO ACTION) or with RESTRICT
  // to a wiped parent, so a single row in any of them used to abort the
  // whole wipe with a 500. Refund events go before preorders (RESTRICT).
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('accounting_installment_interest')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('accounting_supplier_links')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('accounting_marketplace_settlements')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_partner_project_payouts')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_preorder_refund_events')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_container_preorders')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_proforma_invoices')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('settlement_allocations')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_field_returns')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });

  // 1. Operational tables
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('customer_installments')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('customer_installment_plans')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('quotation_items')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('quotations')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });

  await trx
    .deleteFrom('sale_items')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('sale_payments')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('held_sale_items')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('held_sales')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('sales')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();

  await trx
    .deleteFrom('purchase_items')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('purchase_attachments')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('purchases')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();

  await trx
    .deleteFrom('return_items')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('return_documents')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();

  await trx
    .deleteFrom('cashier_shifts')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('treasury_transactions')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('expenses')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();

  await trx
    .deleteFrom('customer_payments')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('customer_ledger')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('customers')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();

  // Van rows that block trips / reps / products (INV-TENANT-WIPE-FK-CLOSURE):
  // load requisitions block trips + reps, stock transfers block reps,
  // transfer items + damaged swaps block products. The CASCADE / SET NULL
  // children (visits, targets, fleet, settlements, trip costs) are wiped
  // here too so the store is white instead of keeping stale van rows.
  // Transfer items go before transfers, drivers/oil/fuel before vehicles.
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_load_requisitions')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_stock_transfer_items')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_stock_transfers')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_damaged_swaps')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_field_visits')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('delivery_rep_targets')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('fleet_vehicle_drivers')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('fleet_oil_changes')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('fleet_fuel_logs')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('fleet_vehicles')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_rep_financial_settlements')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_trip_expenses')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_trip_packaging_movements')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_store_visits')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_trade_marketing_surveys')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_rep_live_breadcrumbs')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });

  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('van_sales_trips')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await trx
    .deleteFrom('delivery_representatives')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();

  await trx
    .deleteFrom('stock_transfer_items')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('stock_transfers')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('stock_count_items')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('stock_count_sessions')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('damaged_stock_records')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('stock_movements')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('product_location_stock')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();

  // Manufacturing & Work Orders (must be deleted before products/stock)
  await trx
    .deleteFrom('manufacturing_wo_consumptions')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .where(
      'work_order_id',
      'in',
      trx
        .selectFrom('manufacturing_work_orders')
        .select('id')
        .where(sql<boolean>`tenant_id = ${tenantId}`),
    )
    .execute();
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('manufacturing_wo_operations')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await trx
    .deleteFrom('manufacturing_work_orders')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();

  await trx
    .deleteFrom('manufacturing_bom_lines')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .where(
      'bom_id',
      'in',
      trx
        .selectFrom('manufacturing_boms')
        .select('id')
        .where(sql<boolean>`tenant_id = ${tenantId}`),
    )
    .execute();
  await trx
    .deleteFrom('manufacturing_boms')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();

  // Import rows that block shipments / lots / partners / products
  // (INV-TENANT-WIPE-FK-CLOSURE): allocations block lots + products,
  // lots block products, receipts + late-expense events block shipments,
  // refund events block deposits. Receipts go after stock_movements
  // (deleted in section 1), which reference them with RESTRICT.
  // Project partners go before projects, refund events before deposits,
  // allocations before lots.
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_sale_allocations')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_inventory_lots')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_inventory_receipts')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_inventory_receipt_reversals')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_late_expense_events')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_container_refund_events')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_container_deposits')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_broker_advances')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_broker_expenses')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_broker_capitalizations')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_documents')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_qc_inspections')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_reconciliation_exceptions')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_aci_compliance')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_quotations')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_sample_orders')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_suppliers_meta')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_project_partners')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_sourcing_trips')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_projects')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_customs_brokers')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_customs_tariffs')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_fx_acquisitions')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_partner_ledger')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_approval_requests')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });

  // Import & Export Shipments (must be deleted before products/suppliers)
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_sale_partner_shares')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_sales_and_profit')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_shipment_items')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_shipments')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });

  // Suppliers must go AFTER import_shipments: import_shipments.supplier_id
  // references suppliers.id ON DELETE RESTRICT (migration 2036), so deleting
  // suppliers first fails with 23503 and the API answers 409 naming import_shipments.
  await trx
    .deleteFrom('supplier_payment_schedule_logs')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('supplier_payment_schedules')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('supplier_payments')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('supplier_ledger')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('suppliers')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('import_partners')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });

  // Maintenance & Trade-in & Online Orders & Pharmacy
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('maintenance_ticket_parts')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('maintenance_tickets')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('trade_in_transactions')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('online_orders')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });

  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('pharmacy_clinical_services')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('pharmacy_shortages')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('pharmacy_prescriptions')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await deleteTenantBatchRows(trx, 'pharmacy_batches', tenantId);
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('pharmacy_drugs')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });

  // Price change runs & allocations
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('sale_line_stock_allocations')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('price_change_items')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('price_change_runs')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });

  await trx
    .deleteFrom('product_offers')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('product_units')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('product_customer_prices')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('product_pricing_profiles')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('pricing_rules')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('products')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('product_categories')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();

  // 2. HR tables (ordered strictly from child leaf to parent root)
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_payroll_loan_deduction_allocations')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_payroll_item_adjustments')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_payroll_run_items')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_employee_adjustments')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_payroll_runs')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_employee_loan_installments')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_employee_loans')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_employee_ledger')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_employee_assets')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_attendance_exceptions')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_attendance_records')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_leave_requests')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_leave_types')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_compensation_packages')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_employment_contracts')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_employee_documents')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_employee_contacts')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_holidays')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_employees')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_positions')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_job_titles')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('hr_departments')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });

  // 3. Accounting & Journals
  // Treasury transfers reference journals with RESTRICT
  // (INV-TENANT-WIPE-FK-CLOSURE): they must go before the journals.
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('treasury_transfers')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await trx
    .deleteFrom('journal_entry_lines')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  await trx
    .deleteFrom('journal_entries')
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();

  // Services (must be deleted before users)
  await withWipeSavepoint(trx, async () => {
    await trx
      .deleteFrom('services')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });

  // Unlink any audit logs or subscription payments created by users being deleted
  await trx
    .updateTable('audit_logs')
    .set({ created_by: null })
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .where(
      'created_by',
      'in',
      trx
        .selectFrom('users')
        .select('id')
        .where('id', '<>', preservedUserId)
        .where(sql<boolean>`tenant_id = ${tenantId}`),
    )
    .execute();

  await withWipeSavepoint(trx, async () => {
    await trx
      .updateTable('tenant_subscription_payments')
      .set({ created_by: null })
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .where(
        'created_by',
        'in',
        trx
          .selectFrom('users')
          .select('id')
          .where('id', '<>', preservedUserId)
          .where(sql<boolean>`tenant_id = ${tenantId}`),
      )
      .execute();
  });

  // 4. Delete demo users (keep preserved user)
  await trx
    .deleteFrom('users')
    .where('id', '<>', preservedUserId)
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
}

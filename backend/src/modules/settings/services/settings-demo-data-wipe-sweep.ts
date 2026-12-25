import { sql } from '../../../database/kysely';

let sweepSavepointSeq = 0;

/*
 * Setup/platform tables a factory reset preserves. Tenant history
 * and tenant-created content are NOT setup: audit/radar rows, AI
 * knowledge, saved BI reports, sessions/reset tokens, storefront
 * coupons/media and tamper history are swept with operational data.
 * Every other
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
  'approval_rules',
  'branches',
  'cost_centers',
  'currency_exchange_rates',
  'hr_biometric_devices',
  'hr_hr_settings',
  'manufacturing_work_centers',
  'owner_alert_recipients',
  'owner_alert_settings',
  'pos_delivery_aggregators',
  'pos_kitchen_printers',
  'pos_modifier_groups',
  'pos_modifier_options',
  'price_lists',
  'restaurant_table_layouts',
  'restaurant_table_zones',
  'settings',
  'shipping_lines',
  'shipping_ports',
  'stock_locations',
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

export async function sweepOperationalTenantTables(trx: any, tenantId: string): Promise<void> {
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
      const name = `wipe_sweep_${++sweepSavepointSeq}`;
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

let resetSavepointSeq = 0;

/*
 * Preserved setup rows can still carry operational state from the
 * trial: extra-user MFA/branch links, per-rep van stock locations,
 * runtime setting keys, accounting lock dates and closed fiscal
 * periods/years. Reset that state in the same wipe transaction so
 * the tenant is actually white and can post opening data, while the
 * preserved owner login, shop settings, branches, warehouses, chart
 * of accounts and subscription records stay. Optional statements run
 * under a savepoint and only a missing table/column on an older
 * schema is skipped; real failures abort the wipe loudly.
 */
export async function resetPreservedTenantSetup(trx: any, tenantId: string, preservedUserId: any): Promise<void> {
  const optional = async (fn: () => Promise<void>): Promise<void> => {
    const name = `wipe_reset_${++resetSavepointSeq}`;
    await sql`SAVEPOINT ${sql.id(name)}`.execute(trx);
    try {
      await fn();
      await sql`RELEASE SAVEPOINT ${sql.id(name)}`.execute(trx);
    } catch (e: any) {
      await sql`ROLLBACK TO SAVEPOINT ${sql.id(name)}`.execute(trx);
      await sql`RELEASE SAVEPOINT ${sql.id(name)}`.execute(trx);
      const code = e.code || e.cause?.code || e.originalError?.code;
      if (code !== '42P01' && code !== '42703') throw e;
    }
  };

  await optional(async () => {
    await trx
      .deleteFrom('user_branches')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .where('user_id', '<>', preservedUserId)
      .execute();
  });
  await optional(async () => {
    await trx
      .deleteFrom('user_mfa')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .where('user_id', '<>', preservedUserId)
      .execute();
  });
  await optional(async () => {
    await trx
      .updateTable('branches')
      .set({ default_stock_location_id: null })
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .where(
        'default_stock_location_id',
        'in',
        trx
          .selectFrom('stock_locations')
          .select('id')
          .where(sql<boolean>`tenant_id = ${tenantId}`)
          .where('location_type', '=', 'van_stock'),
      )
      .execute();
  });
  await optional(async () => {
    await trx
      .deleteFrom('warehouse_bins')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .where(
        'location_id',
        'in',
        trx
          .selectFrom('stock_locations')
          .select('id')
          .where(sql<boolean>`tenant_id = ${tenantId}`)
          .where('location_type', '=', 'van_stock'),
      )
      .execute();
  });
  await optional(async () => {
    await trx
      .deleteFrom('stock_locations')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .where('location_type', '=', 'van_stock')
      .execute();
  });
  await optional(async () => {
    await trx
      .deleteFrom('settings')
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .where('key', 'in', [
        'kds_tickets_runtime_state',
        'fixed_assets_last_auto_depreciate_month',
        'accounting_integrity_last_run_utc_date',
      ])
      .execute();
  });
  await optional(async () => {
    await trx
      .updateTable('accounting_settings')
      .set({ lock_date_all: null, lock_date_non_adviser: null, lock_date_tax: null })
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await optional(async () => {
    await trx
      .updateTable('accounting_fiscal_periods')
      .set({
        status: 'open',
        closed_at: null,
        closed_by: null,
        closing_notes: null,
        previous_lock_date_all: null,
      })
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
  await optional(async () => {
    await trx
      .updateTable('accounting_fiscal_years')
      .set({
        status: 'open',
        closing_entry_id: null,
        net_profit_loss: 0,
        total_revenue: 0,
        total_expense: 0,
        closed_at: null,
        closed_by: null,
        closing_notes: null,
      })
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
  });
}

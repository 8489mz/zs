import { sql } from '../../../database/kysely';

let sweepSavepointSeq = 0;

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

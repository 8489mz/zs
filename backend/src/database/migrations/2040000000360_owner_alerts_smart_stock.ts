import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000360: Smart Stock Replenishment & Multi-Role Recipients for Owner Radar.
 *
 * 1. owner_alert_settings:
 *    - Smart stock alert toggles (all FALSE by default so existing tenants are never spammed):
 *      stock_replenish_alert_enabled, stock_purchase_alert_enabled,
 *      stock_imminent_alert_enabled, stock_zero_fast_alert_enabled
 *    - Scheduled slots (tenant-local HH:MM): stock_alert_time_am ('10:00'), stock_alert_time_pm ('15:00' nullable)
 *    - Forecasting thresholds: stock_imminent_days_threshold (5), stock_target_cover_days (4)
 * 2. owner_alert_recipients:
 *    - recipient_role ('owner' | 'warehouse_keeper' | 'purchasing_officer'), default 'owner'.
 *      Strictly controlled from Web Settings only; never mutable from Telegram.
 * 3. Indexes:
 *    - Rebuild partial idx_owner_alert_settings_scheduled to cover the new stock alert toggles.
 *    - idx_products_tenant_active_low_stock for O(log n) low-stock scans on active physical products.
 *    - idx_purchase_items_tenant_product_desc for O(log n) DISTINCT ON last-supplier/cost lookups.
 */

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE owner_alert_settings
      ADD COLUMN IF NOT EXISTS stock_replenish_alert_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS stock_purchase_alert_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS stock_imminent_alert_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS stock_zero_fast_alert_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS stock_alert_time_am TEXT NOT NULL DEFAULT '10:00',
      ADD COLUMN IF NOT EXISTS stock_alert_time_pm TEXT NULL DEFAULT '15:00',
      ADD COLUMN IF NOT EXISTS stock_imminent_days_threshold SMALLINT NOT NULL DEFAULT 5,
      ADD COLUMN IF NOT EXISTS stock_target_cover_days SMALLINT NOT NULL DEFAULT 4
  `.execute(db);

  await sql`
    ALTER TABLE owner_alert_recipients
      ADD COLUMN IF NOT EXISTS recipient_role TEXT NOT NULL DEFAULT 'owner'
  `.execute(db);

  await sql`
    ALTER TABLE owner_alert_recipients
      DROP CONSTRAINT IF EXISTS chk_owner_alert_recipients_role
  `.execute(db);

  await sql`
    ALTER TABLE owner_alert_recipients
      ADD CONSTRAINT chk_owner_alert_recipients_role
      CHECK (recipient_role IN ('owner', 'warehouse_keeper', 'purchasing_officer'))
  `.execute(db);

  // Rebuild partial scheduler index to include the new smart stock alerts
  await sql`DROP INDEX IF EXISTS idx_owner_alert_settings_scheduled`.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_owner_alert_settings_scheduled
      ON owner_alert_settings (tenant_id)
      WHERE enabled = TRUE AND (
        daily_digest_enabled OR morning_brief_enabled OR weekly_pulse_enabled
        OR late_shift_open_enabled OR zero_sale_gap_enabled
        OR stock_replenish_alert_enabled OR stock_purchase_alert_enabled
        OR stock_imminent_alert_enabled OR stock_zero_fast_alert_enabled
      )
  `.execute(db);

  // Bounded index for smart low-stock scans (active physical products only)
  const hasProducts = await sql<{ reg: string | null }>`SELECT to_regclass('products')::text AS reg`.execute(db);
  if (hasProducts.rows[0]?.reg) {
    await sql`
      CREATE INDEX IF NOT EXISTS idx_products_tenant_active_low_stock
        ON products (tenant_id, stock_qty, min_stock_qty)
        WHERE is_active = TRUE AND item_type = 'product'
    `.execute(db);
  }

  // Bounded index for O(log n) DISTINCT ON last-supplier & last-purchase-cost lookups
  const hasPurchaseItems = await sql<{ reg: string | null }>`SELECT to_regclass('purchase_items')::text AS reg`.execute(
    db,
  );
  if (hasPurchaseItems.rows[0]?.reg) {
    await sql`
      CREATE INDEX IF NOT EXISTS idx_purchase_items_tenant_product_desc
        ON purchase_items (tenant_id, product_id, id DESC)
        WHERE product_id IS NOT NULL
    `.execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_purchase_items_tenant_product_desc`.execute(db);
  await sql`DROP INDEX IF EXISTS idx_products_tenant_active_low_stock`.execute(db);

  await sql`DROP INDEX IF EXISTS idx_owner_alert_settings_scheduled`.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_owner_alert_settings_scheduled
      ON owner_alert_settings (tenant_id)
      WHERE enabled = TRUE AND (
        daily_digest_enabled OR morning_brief_enabled OR weekly_pulse_enabled
        OR late_shift_open_enabled OR zero_sale_gap_enabled
      )
  `.execute(db);

  await sql`
    ALTER TABLE owner_alert_recipients
      DROP CONSTRAINT IF EXISTS chk_owner_alert_recipients_role
  `.execute(db);

  await sql`
    ALTER TABLE owner_alert_recipients
      DROP COLUMN IF EXISTS recipient_role
  `.execute(db);

  await sql`
    ALTER TABLE owner_alert_settings
      DROP COLUMN IF EXISTS stock_target_cover_days,
      DROP COLUMN IF EXISTS stock_imminent_days_threshold,
      DROP COLUMN IF EXISTS stock_alert_time_pm,
      DROP COLUMN IF EXISTS stock_alert_time_am,
      DROP COLUMN IF EXISTS stock_zero_fast_alert_enabled,
      DROP COLUMN IF EXISTS stock_imminent_alert_enabled,
      DROP COLUMN IF EXISTS stock_purchase_alert_enabled,
      DROP COLUMN IF EXISTS stock_replenish_alert_enabled
  `.execute(db);
}

export const migration = { up, down };

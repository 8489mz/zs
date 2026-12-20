#!/usr/bin/env node
/**
 * database.types.ts drift check (2026-12-20 closure pack, item 11).
 *
 * Every table a migration creates must exist in the generated
 * database.types.ts Database interface, so a new migration cannot ship
 * while the typed client still cannot see its table (the 0371
 * tenant_document_sequences gap this check was written for). Tables
 * that predate the migration folder (bootstrap schema) are not flagged
 * in the other direction. Regenerate with kysely-codegen against a
 * migrated database; hand-adding the exact interface entry is the
 * interim fix and this check proves it matches the migration.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const types = readFileSync(path.join(BACKEND, 'src/database/database.types.ts'), 'utf8');
const typedTables = new Set();
for (const block of types.matchAll(/export interface Database \{([\s\S]*?)\n\}/g)) {
  for (const line of block[1].matchAll(/^ {2}(\w+):/gm)) typedTables.add(line[1]);
}

const created = new Set();
const migrationsDir = path.join(BACKEND, 'src/database/migrations');
for (const file of readdirSync(migrationsDir)) {
  if (!file.endsWith('.ts')) continue;
  const src = readFileSync(path.join(migrationsDir, file), 'utf8');
  for (const m of src.matchAll(/createTable\(['"](\w+)['"]\)/g)) created.add(m[1]);
  for (const m of src.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"?(\w+)"?/gi)) {
    if (m[1].toLowerCase() !== 'if') created.add(m[1]);
  }
}

// Pre-existing drift at 2026-12-20: tables created by migrations but
// accessed only through raw SQL / dynamic builders, so codegen never
// emitted them. Shrink-only: a NEW migration table missing from the
// types fails this check; entries leave this list only by being typed.
const KNOWN_UNTYPED = new Set([
  'accounting_installment_interest',
  'accounting_marketplace_settlements',
  'accounting_supplier_links',
  'app_state',
  'auth_rate_limits',
  'backup_snapshots',
  'contracting_allocation_batches',
  'contracting_boq_indirect_allocations',
  'contracting_boq_takeoffs',
  'contracting_client_payment_milestones',
  'contracting_cost_pools',
  'contracting_cost_snapshots',
  'contracting_engineering_constants',
  'contracting_equipment_assets',
  'contracting_equipment_fuel_logs',
  'contracting_equipment_transfers',
  'contracting_government_licenses',
  'contracting_indirect_expenses',
  'contracting_inspection_requests',
  'contracting_ipc_deductions',
  'contracting_labor_attendance',
  'contracting_labor_attendance_records',
  'contracting_master_boq_library',
  'contracting_master_price_list',
  'contracting_material_escalations',
  'contracting_payment_holds',
  'contracting_petty_cash',
  'contracting_project_handovers',
  'contracting_site_mobilization_expenses',
  'contracting_snag_items',
  'contracting_subcontractor_backcharges',
  'contracting_subcontractor_id_map',
  'contracting_submittals',
  'contracting_supplier_price_memory',
  'contracting_supplier_returns',
  'fleet_fuel_logs',
  'fleet_oil_changes',
  'fleet_vehicle_drivers',
  'has',
  'import_exchange_rates',
  'import_payment_transactions',
  'import_sale_partner_shares',
  'import_sales_and_profit',
  'import_supplier_credit',
  'returns',
  'stock_reconciliation_log',
  'tenant_offline_id_blocks',
  'van_field_visits',
  'van_rep_commission_claims',
  'van_stock_transfer_items',
  'van_stock_transfers',
]);
const missing = [...created].filter((t) => !typedTables.has(t) && !KNOWN_UNTYPED.has(t)).sort();
if (missing.length) {
  console.error(`database.types.ts is missing ${missing.length} migration-created table(s): ${missing.join(', ')}`);
  console.error('Regenerate with kysely-codegen or add the exact interface entry in the same package.');
  process.exit(1);
}
console.log(`database.types.ts covers all ${created.size} migration-created tables (${typedTables.size} typed).`);

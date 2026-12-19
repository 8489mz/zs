import { strict as assert } from 'node:assert';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, Migrator, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { FileMigrationProvider } from '../../src/database/migration-provider';
import {
  exportTenantPackage,
  importTenantPackage,
  previewTenantPackage,
  RESERVED_OFFLINE_ID_BASE,
  TenantPackageError,
} from '../../src/core/tenant-transfer/tenant-package';
import { resolveTenantPackage } from '../../src/core/tenant-transfer/backup-bundle';
import { verifyTamperAuditHashChain } from '../../src/core/tenant-transfer/transfer-tamper-chain';
import { inspectAccountingIntegrity } from '../../src/modules/accounting/accounting-integrity';

/**
 * Full Bidirectional E2E Round-Trip Verification (Electron Offline <-> SaaS Cloud)
 * over ALL 456+ real PostgreSQL migrations in PGlite:
 *
 * 1. Boots the full production schema (including all 34 triggers: fn_tamper_evident_audit_trigger, etc.)
 *    once and clones it cleanly via PGlite dumpDataDir() into:
 *    - electronDb (Electron Offline source, tenant 'default')
 *    - cloudDb    (Multi-tenant Cloud SaaS with 'zs' platform + pre-existing 'tenant-existing' occupying IDs 1..50!)
 *    - electron2Db (Freshly activated Electron install with existing 'activation.license')
 * 2. Seeds a realistic, financially balanced tenant on electronDb (branches<->locations cycle, hierarchical COA,
 *    accounting_settings id=1 + clearing_account_id soft FK, cash/credit/edited/cancelled sales, sales return,
 *    purchase, customer payment, closed cashier shift with safe_drop + reversed safe_drop request_key + variance
 *    journal with employee partner_id->users.id, van_store_visits numeric account_id, treasury_transfer,
 *    bank_statement soft account_id, PDC cheque with dedup_key, stock_transfer, manufacturing BOM + bom_lines
 *    multi-hop child table without tenant_id, user_mfa, operation_executions, and live tamper_audit_logs).
 *    Asserts 0 drifts BEFORE export.
 * 3. Direction 1 (Electron -> SaaS Cloud, forced ID Remapping):
 *    - AES-256-GCM encrypted export -> Preview (recommendedStrategy='remap') -> Atomic tenant creation + import.
 *    - Asserts ALL IDs changed, 0 drifts across ALL 23+ AccountingIntegrityService checks, 100% valid
 *      tamper_audit_logs SHA-256 chain, role super_admin->admin, username 'zs' renamed, activation.license stripped,
 *      settings IDs & dedup_key & request_key remapped, multi-hop child table preserved, 'tenant-existing' untouched.
 *    - Asserts Safeguard #1: Cloud self-import (allowTenantPlanUpdate=false) NEVER modifies tenants.plan_id.
 * 4. Direction 2 (SaaS Cloud -> Electron Offline):
 *    - Cloud export with offlineIdBlock -> Import into activated electron2Db -> strategyUsed='preserve',
 *      activation.license intact, plan_id preserved, ALL sequences >= 1,000,000,000, 0 drifts, valid tamper chain.
 * 5. Return Leg (Electron Offline new sale/customer -> back to SaaS Cloud):
 *    - Offline customer lands at 1,000,000,000+ -> Re-import into Cloud ('preserve') -> 0 drifts, Cloud sequences
 *      remain < 1,000,000,000, 'tenant-existing' untouched.
 * 6. All 7 Fail-Closed Negative Cases (wrong passphrase, corrupted byte, unregistered source_type, sensitive
 *    zatca_egs_units.device_uuid conflict, empty/newer migration, injected accounting drift rollback, 'zs' target).
 */

async function createMigratedTemplateDump(): Promise<Blob | File> {
  const [{ pg_trgm }, { btree_gist }, { pgcrypto }, { uuid_ossp }] = await Promise.all([
    import('@electric-sql/pglite/contrib/pg_trgm' as string),
    import('@electric-sql/pglite/contrib/btree_gist' as string),
    import('@electric-sql/pglite/contrib/pgcrypto' as string),
    import('@electric-sql/pglite/contrib/uuid_ossp' as string),
  ]);
  const pg = await freshPGlite({ extensions: { pg_trgm, btree_gist, pgcrypto, uuid_ossp } });
  const origQuery = pg.query.bind(pg);
  (pg as any).query = async (query: string, params?: any[], options?: any) => {
    if (!params || params.length === 0) {
      const results = await pg.exec(query, options);
      return results[results.length - 1] ?? { rows: [], fields: [], affectedRows: 0 };
    }
    return origQuery(query, params, options);
  };
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    const migrator = new Migrator({
      db,
      provider: new FileMigrationProvider(path.resolve(__dirname, '../../src/database/migrations')),
    });
    const { error } = await migrator.migrateToLatest();
    if (error) throw error;
    return await pg.dumpDataDir('none');
  } finally {
    await db.destroy();
  }
}

async function cloneFromTemplate(dump: Blob | File): Promise<{ pg: PGlite; db: Kysely<any> }> {
  const [{ pg_trgm }, { btree_gist }, { pgcrypto }, { uuid_ossp }] = await Promise.all([
    import('@electric-sql/pglite/contrib/pg_trgm' as string),
    import('@electric-sql/pglite/contrib/btree_gist' as string),
    import('@electric-sql/pglite/contrib/pgcrypto' as string),
    import('@electric-sql/pglite/contrib/uuid_ossp' as string),
  ]);
  const pg = new PGlite({
    loadDataDir: dump,
    extensions: { pg_trgm, btree_gist, pgcrypto, uuid_ossp },
  });
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  return { pg, db };
}

function assertZeroDrifts(label: string, report: Awaited<ReturnType<typeof inspectAccountingIntegrity>>): void {
  const failed = report.checks.filter((c) => c.count > 0);
  assert.equal(
    report.passed,
    true,
    `${label}: expected 0 accounting drifts, got ${failed.map((c) => `${c.code}=${c.count} (${JSON.stringify(c.samples.slice(0, 2))})`).join(' | ')}`,
  );
}

interface SeedIds {
  branch1Id: number;
  branch2Id: number;
  loc1Id: number;
  loc2Id: number;
  ownerUserId: number;
  cashierUserId: number;
  cashAccId: number;
  safeAccId: number;
  bankAccId: number;
  clearingAccId: number;
  custCashId: number;
  custCreditId: number;
  suppId: number;
  prod1Id: number;
  saleCashId: number;
  saleCreditId: number;
  saleEditedId: number;
  returnId: number;
  shiftId: number;
  safeDrop2TtId: number;
  chequeId: number;
  bomId: number;
}

async function seedRealisticElectronTenant(db: Kysely<any>): Promise<SeedIds> {
  const tenantId = 'default';
  const accountId = 'default:main';
  const shiftStart = new Date('2026-11-10T08:00:00.000Z');
  const txnTime = new Date('2026-11-10T10:00:00.000Z');
  const shiftEnd = new Date('2026-11-10T18:00:00.000Z');

  await sql`
    INSERT INTO tenants (id, slug, business_name, owner_name, owner_phone, owner_email, activity_type, plan_id, extra_features, country_code, status, trial_starts_at, trial_ends_at, activated_at)
    VALUES (${tenantId}, 'electron-shop', 'متجر الإلكترون التجريبي', 'أحمد محمود', '01099887766', 'owner@shop.test', 'supermarket', 'plan_pro', '["van_sales"]'::jsonb, 'EG', 'active', now(), now() + interval '10 years', now())
    ON CONFLICT (id) DO UPDATE SET business_name = excluded.business_name, plan_id = excluded.plan_id, extra_features = excluded.extra_features
  `.execute(db);

  // 1. Branches & stock locations (mutual circular FK!)
  const b1 = (
    await sql<{ id: number }>`
    INSERT INTO branches (tenant_id, account_id, name, code, is_active) VALUES (${tenantId}, ${accountId}, 'الفرع الرئيسي', 'BR-1', true) RETURNING id
  `.execute(db)
  ).rows[0].id;
  const b2 = (
    await sql<{ id: number }>`
    INSERT INTO branches (tenant_id, account_id, name, code, is_active) VALUES (${tenantId}, ${accountId}, 'فرع الإسكندرية', 'BR-2', true) RETURNING id
  `.execute(db)
  ).rows[0].id;

  const loc1 = (
    await sql<{ id: number }>`
    INSERT INTO stock_locations (tenant_id, account_id, branch_id, name, code, location_type, is_active)
    VALUES (${tenantId}, ${accountId}, ${b1}, 'مخزن الرئيسي', 'LOC-1', 'branch_stock', true) RETURNING id
  `.execute(db)
  ).rows[0].id;
  const loc2 = (
    await sql<{ id: number }>`
    INSERT INTO stock_locations (tenant_id, account_id, branch_id, name, code, location_type, is_active)
    VALUES (${tenantId}, ${accountId}, ${b2}, 'مخزن الإسكندرية', 'LOC-2', 'branch_stock', true) RETURNING id
  `.execute(db)
  ).rows[0].id;

  await sql`UPDATE branches SET default_stock_location_id = ${loc1} WHERE id = ${b1}`.execute(db);
  await sql`UPDATE branches SET default_stock_location_id = ${loc2} WHERE id = ${b2}`.execute(db);

  // 2. Settings (including desktop-local keys that MUST NOT leak to Cloud + ID settings that MUST remap)
  const settingsRows: Array<[string, string]> = [
    ['currency', JSON.stringify('EGP')],
    ['primaryBranchId', JSON.stringify(String(b1))],
    ['currentLocationId', JSON.stringify(String(loc1))],
    ['defaultStockLocationId', JSON.stringify(String(loc1))],
    ['activation.license', JSON.stringify({ machineId: 'OLD-ELECTRON-PC', signature: 'sig-old' })],
    ['backupFolderPath', 'C:\\OldBackups'],
  ];
  for (const [k, v] of settingsRows) {
    await sql`
      INSERT INTO settings (tenant_id, account_id, key, value) VALUES (${tenantId}, ${accountId}, ${k}, ${v})
      ON CONFLICT (tenant_id, key) DO UPDATE SET value = excluded.value
    `.execute(db);
  }

  // 3. Users (owner with super_admin + reserved username 'zs' to verify Cloud sanitization!) + user_mfa + hr + rep
  const ownerUserId = (
    await sql<{ id: number }>`
    INSERT INTO users (tenant_id, account_id, username, display_name, password_hash, password_salt, role, is_active, permissions_json, default_branch_id)
    VALUES (${tenantId}, ${accountId}, 'zs', 'مالك المتجر', '$2b$10$hashplaceholder1', 'salt1', 'super_admin', true, '["canManageBackups"]', ${b1}) RETURNING id
  `.execute(db)
  ).rows[0].id;
  const cashierUserId = (
    await sql<{ id: number }>`
    INSERT INTO users (tenant_id, account_id, username, display_name, password_hash, password_salt, role, is_active, permissions_json, default_branch_id)
    VALUES (${tenantId}, ${accountId}, 'cashier1', 'كاشير الوردية', '$2b$10$hashplaceholder2', 'salt2', 'cashier', true, '["pos"]', ${b1}) RETURNING id
  `.execute(db)
  ).rows[0].id;

  await sql`INSERT INTO user_branches (tenant_id, account_id, user_id, branch_id) VALUES (${tenantId}, ${accountId}, ${ownerUserId}, ${b1}), (${tenantId}, ${accountId}, ${cashierUserId}, ${b1})`.execute(
    db,
  );
  await sql`
    INSERT INTO user_mfa (user_id, tenant_id, account_id, secret_encrypted, recovery_codes, confirmed_at)
    VALUES (${ownerUserId}, ${tenantId}, ${accountId}, 'v1:encrypted-local-mfa-secret', '[]'::jsonb, now())
  `.execute(db);

  const hrEmpId = (
    await sql<{ id: number }>`
    INSERT INTO hr_employees (tenant_id, account_id, employee_no, first_name, last_name, display_name, status, branch_id)
    VALUES (${tenantId}, ${accountId}, 'EMP-001', 'أحمد', 'مبيعات', 'أحمد مبيعات', 'active', ${b1}) RETURNING id
  `.execute(db)
  ).rows[0].id;
  const repId = (
    await sql<{ id: number }>`
    INSERT INTO delivery_representatives (tenant_id, account_id, name, phone, is_active)
    VALUES (${tenantId}, ${accountId}, 'مندوب التوزيع', '01122334455', true) RETURNING id
  `.execute(db)
  ).rows[0].id;

  // 4. Hierarchical Chart of Accounts (GENERATED ALWAYS AS IDENTITY + self-ref parent_id)
  async function mkAcc(
    code: string,
    name: string,
    accountType: string,
    accountGroup: string,
    normalBalance: string,
    parentId: number | null,
    flags: { isCashBank?: boolean; isReceivable?: boolean; isPayable?: boolean; isInventory?: boolean } = {},
  ): Promise<number> {
    return (
      await sql<{ id: number }>`
        INSERT INTO accounting_accounts (
          tenant_id, account_id, code, name_ar, name_en, account_type, account_group, normal_balance, parent_id,
          is_active, is_system, is_cash_bank, is_receivable, is_payable, is_inventory
        ) VALUES (
          ${tenantId}, ${accountId}, ${code}, ${name}, ${code}, ${accountType}, ${accountGroup}, ${normalBalance}, ${parentId},
          true, true, ${Boolean(flags.isCashBank)}, ${Boolean(flags.isReceivable)}, ${Boolean(flags.isPayable)}, ${Boolean(flags.isInventory)}
        )
        ON CONFLICT (tenant_id, code) DO UPDATE SET
          name_ar = excluded.name_ar,
          parent_id = coalesce(excluded.parent_id, accounting_accounts.parent_id),
          is_cash_bank = excluded.is_cash_bank,
          is_receivable = excluded.is_receivable,
          is_payable = excluded.is_payable,
          is_inventory = excluded.is_inventory,
          is_active = true
        RETURNING id
      `.execute(db)
    ).rows[0].id;
  }

  const accAssets = await mkAcc('1000', 'الأصول', 'asset', 'assets', 'debit', null);
  const accCash = await mkAcc('1110', 'درج الكاشير', 'asset', 'cash', 'debit', accAssets, { isCashBank: true });
  const accSafe = await mkAcc('1111', 'الخزينة الرئيسية', 'asset', 'cash', 'debit', accAssets, { isCashBank: true });
  const accBank = await mkAcc('1120', 'البنك', 'asset', 'bank', 'debit', accAssets, { isCashBank: true });
  const accPdc = await mkAcc('1121', 'شيكات تحت التحصيل', 'asset', 'pdc', 'debit', accAssets);
  const accAr = await mkAcc('1130', 'العملاء', 'asset', 'receivable', 'debit', accAssets, { isReceivable: true });
  const accInv = await mkAcc('1140', 'المخزون', 'asset', 'inventory', 'debit', accAssets, { isInventory: true });
  const accClearing = await mkAcc('1199', 'حساب تسوية', 'asset', 'clearing', 'debit', accAssets);
  const accLiab = await mkAcc('2000', 'الالتزامات', 'liability', 'liabilities', 'credit', null);
  const accAp = await mkAcc('2110', 'الموردون', 'liability', 'payable', 'credit', accLiab, { isPayable: true });
  const accEq = await mkAcc('3000', 'حقوق الملكية', 'equity', 'equity', 'credit', null);
  const accCapital = await mkAcc('3100', 'رأس المال الافتتاحي', 'equity', 'equity', 'credit', accEq);
  const accRev = await mkAcc('4000', 'الإيرادات', 'revenue', 'revenue', 'credit', null);
  const accSales = await mkAcc('4100', 'إيرادات المبيعات', 'revenue', 'revenue', 'credit', accRev);
  const accSalesRet = await mkAcc('4110', 'مرتجعات المبيعات', 'contra_revenue', 'revenue', 'debit', accRev);
  const accCogsRoot = await mkAcc('5000', 'التكلفة', 'expense', 'cogs', 'debit', null);
  const accCogs = await mkAcc('5100', 'تكلفة البضاعة المباعة', 'expense', 'cogs', 'debit', accCogsRoot);
  const accExpRoot = await mkAcc('6000', 'المصروفات', 'expense', 'expenses', 'debit', null);
  const accExp = await mkAcc('6100', 'مصروفات تشغيلية', 'expense', 'expenses', 'debit', accExpRoot);
  const accVar = await mkAcc('6950', 'فروق عجز الكاشير', 'expense', 'expenses', 'debit', accExpRoot);

  await sql`
    INSERT INTO accounting_settings (
      id, tenant_id, account_id, cash_account_id, bank_account_id, customer_receivable_account_id,
      supplier_payable_account_id, inventory_account_id, sales_revenue_account_id, sales_discount_account_id,
      cogs_account_id, purchase_account_id, expenses_account_id, sales_tax_account_id, purchase_tax_account_id,
      manufacturing_overhead_account_id, clearing_account_id
    ) VALUES (
      1, ${tenantId}, ${accountId}, ${accCash}, ${accBank}, ${accAr},
      ${accAp}, ${accInv}, ${accSales}, ${accSalesRet},
      ${accCogs}, ${accInv}, ${accExp}, ${accLiab}, ${accAssets},
      ${accExp}, ${accClearing}
    )
    ON CONFLICT (tenant_id, id) DO UPDATE SET
      cash_account_id = excluded.cash_account_id,
      bank_account_id = excluded.bank_account_id,
      customer_receivable_account_id = excluded.customer_receivable_account_id,
      supplier_payable_account_id = excluded.supplier_payable_account_id,
      inventory_account_id = excluded.inventory_account_id,
      sales_revenue_account_id = excluded.sales_revenue_account_id,
      sales_discount_account_id = excluded.sales_discount_account_id,
      cogs_account_id = excluded.cogs_account_id,
      purchase_account_id = excluded.purchase_account_id,
      expenses_account_id = excluded.expenses_account_id,
      sales_tax_account_id = excluded.sales_tax_account_id,
      purchase_tax_account_id = excluded.purchase_tax_account_id,
      manufacturing_overhead_account_id = excluded.manufacturing_overhead_account_id,
      clearing_account_id = excluded.clearing_account_id
  `.execute(db);

  // 5. Partners & Products & Manufacturing BOM + BOM lines (child table with its own tenant_id (migration 0366))
  const custCashId = (
    await sql<{ id: number }>`
    INSERT INTO customers (tenant_id, account_id, name, phone, balance, portal_token)
    VALUES (${tenantId}, ${accountId}, 'عميل نقدي', '01000000001', 0, 'portal-tok-cash-1') RETURNING id
  `.execute(db)
  ).rows[0].id;
  const custCreditId = (
    await sql<{ id: number }>`
    INSERT INTO customers (tenant_id, account_id, name, phone, balance, portal_token)
    VALUES (${tenantId}, ${accountId}, 'عميل آجل رئيسي', '01000000002', 50, 'portal-tok-credit-2') RETURNING id
  `.execute(db)
  ).rows[0].id;
  const suppId = (
    await sql<{ id: number }>`
    INSERT INTO suppliers (tenant_id, account_id, name, phone, balance)
    VALUES (${tenantId}, ${accountId}, 'مورد الجملة الأول', '01000000099', 1000) RETURNING id
  `.execute(db)
  ).rows[0].id;

  const prod1Id = (
    await sql<{ id: number }>`
    INSERT INTO products (tenant_id, account_id, name, barcode, retail_price, wholesale_price, cost_price, stock_qty, is_active)
    VALUES (${tenantId}, ${accountId}, 'منتج اختبار قياسي', 'BC-TEST-001', 100, 90, 50, 14, true) RETURNING id
  `.execute(db)
  ).rows[0].id;
  const prod2Id = (
    await sql<{ id: number }>`
    INSERT INTO products (tenant_id, account_id, name, barcode, retail_price, wholesale_price, cost_price, stock_qty, is_active)
    VALUES (${tenantId}, ${accountId}, 'خامة تصنيع أساسية', 'BC-RAW-002', 20, 18, 10, 0, true) RETURNING id
  `.execute(db)
  ).rows[0].id;

  // Multi-hop child table test: manufacturing_boms -> manufacturing_bom_lines (own tenant_id since migration 0366)
  const bomId = (
    await sql<{ id: number }>`
    INSERT INTO manufacturing_boms (tenant_id, account_id, product_id, quantity, overhead_cost, expected_cost, is_active)
    VALUES (${tenantId}, ${accountId}, ${prod1Id}, 1, 0, 20, true) RETURNING id
  `.execute(db)
  ).rows[0].id;
  await sql`
    INSERT INTO manufacturing_bom_lines (tenant_id, bom_id, component_product_id, quantity, unit_name)
    VALUES (${tenantId}, ${bomId}, ${prod2Id}, 2, 'قطعة')
  `.execute(db);

  // Stock locations balance: loc1 = 12, loc2 = 2 -> total = 14 (matches products.stock_qty = 14!)
  await sql`
    INSERT INTO product_location_stock (tenant_id, account_id, product_id, location_id, qty)
    VALUES (${tenantId}, ${accountId}, ${prod1Id}, ${loc1}, 12), (${tenantId}, ${accountId}, ${prod1Id}, ${loc2}, 2)
  `.execute(db);

  // Helper to post balanced journal entries cleanly
  let jeSeq = 1;
  async function postJe(params: {
    sourceType: string;
    sourceId: number | null;
    dedupKey?: string | null;
    description: string;
    reversalOf?: number | null;
    lines: Array<{
      accountId: number;
      debit: number;
      credit: number;
      partnerType?: string;
      partnerId?: number | null;
    }>;
  }): Promise<number> {
    const entryNo = `JE-261110-${String(jeSeq++).padStart(4, '0')}`;
    const jeId = (
      await sql<{ id: number }>`
        INSERT INTO journal_entries (
          tenant_id, account_id, entry_no, entry_date, description, status,
          source_type, source_id, dedup_key, branch_id, location_id, posted_by, reversal_of_entry_id
        ) VALUES (
          ${tenantId}, ${accountId}, ${entryNo}, '2026-11-10', ${params.description}, 'posted',
          ${params.sourceType}, ${params.sourceId}, ${params.dedupKey ?? null}, ${b1}, ${loc1}, ${ownerUserId}, ${params.reversalOf ?? null}
        ) RETURNING id
      `.execute(db)
    ).rows[0].id;
    for (const l of params.lines) {
      await sql`
        INSERT INTO journal_entry_lines (
          tenant_id, journal_entry_id, account_id, debit, credit, partner_type, partner_id, branch_id, location_id
        ) VALUES (
          ${tenantId}, ${jeId}, ${l.accountId}, ${l.debit}, ${l.credit}, ${l.partnerType ?? 'none'}, ${l.partnerId ?? null}, ${b1}, ${loc1}
        )
      `.execute(db);
    }
    return jeId;
  }

  // 6. Opening Cash Capital (Dr 1110 Cash 1000 / Cr 3100 Capital 1000) — opening_balance excluded from cash treasury check
  await postJe({
    sourceType: 'opening_balance',
    sourceId: null,
    description: 'رصيد نقدي افتتاحي',
    lines: [
      { accountId: accCash, debit: 1000, credit: 0 },
      { accountId: accCapital, debit: 0, credit: 1000 },
    ],
  });

  // 7. Purchase #1 (20 units @ 50 = 1000 on credit from suppId)
  const purchaseId = (
    await sql<{ id: number }>`
    INSERT INTO purchases (tenant_id, account_id, doc_no, supplier_id, branch_id, location_id, subtotal, total, paid_amount, payment_type, status, created_by, created_at)
    VALUES (${tenantId}, ${accountId}, 'PUR-261110-0001', ${suppId}, ${b1}, ${loc1}, 1000, 1000, 0, 'credit', 'posted', ${ownerUserId}, ${txnTime}) RETURNING id
  `.execute(db)
  ).rows[0].id;
  await sql`
    INSERT INTO purchase_items (tenant_id, account_id, purchase_id, product_id, product_name, qty, unit_cost, line_total, unit_name, unit_multiplier)
    VALUES (${tenantId}, ${accountId}, ${purchaseId}, ${prod1Id}, 'منتج اختبار قياسي', 20, 50, 1000, 'قطعة', 1)
  `.execute(db);
  await sql`
    INSERT INTO stock_movements (tenant_id, account_id, product_id, location_id, branch_id, movement_type, qty, before_qty, after_qty, reason, note, unit_cost, total_cost, reference_type, reference_id, created_by)
    VALUES (${tenantId}, ${accountId}, ${prod1Id}, ${loc1}, ${b1}, 'purchase', 20, 0, 20, 'purchase', '', 50, 1000, 'purchase', ${purchaseId}, ${ownerUserId})
  `.execute(db);
  await sql`
    INSERT INTO supplier_ledger (tenant_id, account_id, supplier_id, entry_type, amount, balance_after, note, reference_type, reference_id, created_by)
    VALUES (${tenantId}, ${accountId}, ${suppId}, 'purchase', 1000, 1000, '', 'purchase', ${purchaseId}, ${ownerUserId})
  `.execute(db);
  await postJe({
    sourceType: 'purchase',
    sourceId: purchaseId,
    dedupKey: `purchase:${purchaseId}`,
    description: 'فاتورة مشتريات',
    lines: [
      { accountId: accInv, debit: 1000, credit: 0 },
      { accountId: accAp, debit: 0, credit: 1000, partnerType: 'supplier', partnerId: suppId },
    ],
  });

  // 8. Closed Cashier Shift #1 (opened by cashierUserId)
  const shiftId = (
    await sql<{ id: number }>`
    INSERT INTO cashier_shifts (
      tenant_id, account_id, doc_no, branch_id, location_id, opened_by, status,
      opening_cash, expected_cash, counted_cash, variance, created_at, closed_at
    ) VALUES (
      ${tenantId}, ${accountId}, 'SHF-261110-0001', ${b1}, ${loc1}, ${cashierUserId}, 'closed',
      500, 800, 790, -10, ${shiftStart}, ${shiftEnd}
    ) RETURNING id
  `.execute(db)
  ).rows[0].id;

  // 9. Cash Sale #1 inside shift: 4 units @ 100 = 400 (COGS = 200)
  const saleCashId = (
    await sql<{ id: number }>`
    INSERT INTO sales (
      tenant_id, account_id, doc_no, customer_id, branch_id, location_id, subtotal, discount, tax_amount, total,
      paid_amount, payment_type, status, sale_origin, created_by, created_at
    ) VALUES (
      ${tenantId}, ${accountId}, 'INV-261110-0001', ${custCashId}, ${b1}, ${loc1}, 400, 0, 0, 400,
      400, 'cash', 'posted', 'pos', ${cashierUserId}, ${txnTime}
    ) RETURNING id
  `.execute(db)
  ).rows[0].id;
  await sql`
    INSERT INTO sale_items (tenant_id, account_id, sale_id, product_id, product_name, qty, unit_price, cost_price, line_total, unit_name, unit_multiplier, price_type)
    VALUES (${tenantId}, ${accountId}, ${saleCashId}, ${prod1Id}, 'منتج اختبار قياسي', 4, 100, 50, 400, 'قطعة', 1, 'retail')
  `.execute(db);
  await sql`
    INSERT INTO sale_payments (tenant_id, account_id, sale_id, payment_channel, amount)
    VALUES (${tenantId}, ${accountId}, ${saleCashId}, 'cash', 400)
  `.execute(db);
  await sql`
    INSERT INTO stock_movements (tenant_id, account_id, product_id, location_id, branch_id, movement_type, qty, before_qty, after_qty, reason, note, unit_cost, total_cost, reference_type, reference_id, created_by)
    VALUES (${tenantId}, ${accountId}, ${prod1Id}, ${loc1}, ${b1}, 'sale', -4, 20, 16, 'sale', '', 50, 200, 'sale', ${saleCashId}, ${cashierUserId})
  `.execute(db);
  await sql`
    INSERT INTO treasury_transactions (tenant_id, account_id, txn_type, payment_channel, chart_account_id, amount, note, reference_type, reference_id, branch_id, location_id, created_by, created_at)
    VALUES (${tenantId}, ${accountId}, 'sale_cash', 'cash', ${accCash}, 400, '', 'sale', ${saleCashId}, ${b1}, ${loc1}, ${cashierUserId}, ${txnTime})
  `.execute(db);
  await postJe({
    sourceType: 'sale',
    sourceId: saleCashId,
    dedupKey: `sale:${saleCashId}`,
    description: 'فاتورة مبيعات نقدية',
    lines: [
      { accountId: accCash, debit: 400, credit: 0 },
      { accountId: accSales, debit: 0, credit: 400 },
      { accountId: accCogs, debit: 200, credit: 0 },
      { accountId: accInv, debit: 0, credit: 200 },
    ],
  });

  // 10. Credit Sale #2 to custCredit: 2 units @ 100 = 200 (COGS = 100)
  const saleCreditId = (
    await sql<{ id: number }>`
    INSERT INTO sales (
      tenant_id, account_id, doc_no, customer_id, branch_id, location_id, subtotal, discount, tax_amount, total,
      paid_amount, payment_type, status, sale_origin, created_by, created_at
    ) VALUES (
      ${tenantId}, ${accountId}, 'INV-261110-0002', ${custCreditId}, ${b1}, ${loc1}, 200, 0, 0, 200,
      0, 'credit', 'posted', 'pos', ${cashierUserId}, ${txnTime}
    ) RETURNING id
  `.execute(db)
  ).rows[0].id;
  await sql`
    INSERT INTO sale_items (tenant_id, account_id, sale_id, product_id, product_name, qty, unit_price, cost_price, line_total, unit_name, unit_multiplier, price_type)
    VALUES (${tenantId}, ${accountId}, ${saleCreditId}, ${prod1Id}, 'منتج اختبار قياسي', 2, 100, 50, 200, 'قطعة', 1, 'retail')
  `.execute(db);
  await sql`
    INSERT INTO stock_movements (tenant_id, account_id, product_id, location_id, branch_id, movement_type, qty, before_qty, after_qty, reason, note, unit_cost, total_cost, reference_type, reference_id, created_by)
    VALUES (${tenantId}, ${accountId}, ${prod1Id}, ${loc1}, ${b1}, 'sale', -2, 16, 14, 'sale', '', 50, 100, 'sale', ${saleCreditId}, ${cashierUserId})
  `.execute(db);
  await sql`
    INSERT INTO customer_ledger (tenant_id, account_id, customer_id, entry_type, amount, balance_after, note, reference_type, reference_id, created_by)
    VALUES (${tenantId}, ${accountId}, ${custCreditId}, 'sale', 200, 200, '', 'sale', ${saleCreditId}, ${cashierUserId})
  `.execute(db);
  await postJe({
    sourceType: 'sale',
    sourceId: saleCreditId,
    dedupKey: `sale:${saleCreditId}`,
    description: 'فاتورة مبيعات آجلة',
    lines: [
      { accountId: accAr, debit: 200, credit: 0, partnerType: 'customer', partnerId: custCreditId },
      { accountId: accSales, debit: 0, credit: 200 },
      { accountId: accCogs, debit: 100, credit: 0 },
      { accountId: accInv, debit: 0, credit: 100 },
    ],
  });

  // 11. Edited Sale #3 (Card/Bank 100) with REVERSED original journal + sale_edit replacement (mutual reversal_of <-> reversed_by!)
  const saleEditedId = (
    await sql<{ id: number }>`
    INSERT INTO sales (
      tenant_id, account_id, doc_no, customer_id, branch_id, location_id, subtotal, discount, tax_amount, total,
      paid_amount, payment_type, status, sale_origin, created_by, created_at
    ) VALUES (
      ${tenantId}, ${accountId}, 'INV-261110-0003', ${custCashId}, ${b1}, ${loc1}, 100, 0, 0, 100,
      100, 'card', 'posted', 'pos', ${cashierUserId}, ${txnTime}
    ) RETURNING id
  `.execute(db)
  ).rows[0].id;
  await sql`
    INSERT INTO sale_items (tenant_id, account_id, sale_id, product_id, product_name, qty, unit_price, cost_price, line_total, unit_name, unit_multiplier, price_type)
    VALUES (${tenantId}, ${accountId}, ${saleEditedId}, ${prod1Id}, 'منتج اختبار قياسي', 1, 100, 50, 100, 'قطعة', 1, 'retail')
  `.execute(db);
  await sql`
    INSERT INTO sale_payments (tenant_id, account_id, sale_id, payment_channel, amount)
    VALUES (${tenantId}, ${accountId}, ${saleEditedId}, 'card', 100)
  `.execute(db);
  await sql`
    INSERT INTO stock_movements (tenant_id, account_id, product_id, location_id, branch_id, movement_type, qty, before_qty, after_qty, reason, note, unit_cost, total_cost, reference_type, reference_id, created_by)
    VALUES (${tenantId}, ${accountId}, ${prod1Id}, ${loc1}, ${b1}, 'sale', -1, 14, 13, 'sale', '', 50, 50, 'sale', ${saleEditedId}, ${cashierUserId})
  `.execute(db);
  const origEditedJeId = await postJe({
    sourceType: 'sale',
    sourceId: saleEditedId,
    description: 'فاتورة قبل التعديل',
    lines: [
      { accountId: accBank, debit: 120, credit: 0 },
      { accountId: accSales, debit: 0, credit: 120 },
    ],
  });
  const revEditedJeId = await postJe({
    sourceType: 'sale_edit_reversal',
    sourceId: saleEditedId,
    reversalOf: origEditedJeId,
    description: 'عكس فاتورة قبل التعديل',
    lines: [
      { accountId: accSales, debit: 120, credit: 0 },
      { accountId: accBank, debit: 0, credit: 120 },
    ],
  });
  await sql`UPDATE journal_entries SET reversed_by_entry_id = ${revEditedJeId} WHERE id = ${origEditedJeId}`.execute(
    db,
  );
  await postJe({
    sourceType: 'sale_edit',
    sourceId: saleEditedId,
    dedupKey: `sale_edit:${saleEditedId}`,
    description: 'فاتورة بعد التعديل',
    lines: [
      { accountId: accBank, debit: 100, credit: 0 },
      { accountId: accSales, debit: 0, credit: 100 },
      { accountId: accCogs, debit: 50, credit: 0 },
      { accountId: accInv, debit: 0, credit: 50 },
    ],
  });

  // 12. Sales Return #1 against Credit Sale #2: 1 unit @ 100 returned (restores stock +1, credits custCredit -100)
  // Running stock balance: +20 -4 -2 -1 +1 = 14 (EXACT match with products.stock_qty = 14 and inv GL = 700!)
  const returnId = (
    await sql<{ id: number }>`
    INSERT INTO return_documents (
      tenant_id, account_id, doc_no, return_type, invoice_id, branch_id, location_id,
      total, settlement_mode, refund_method, note, created_by, created_at
    ) VALUES (
      ${tenantId}, ${accountId}, 'RET-261110-0001', 'sale', ${saleCreditId}, ${b1}, ${loc1},
      100, 'credit_note', 'none', '', ${cashierUserId}, ${txnTime}
    ) RETURNING id
  `.execute(db)
  ).rows[0].id;
  await sql`
    INSERT INTO return_items (tenant_id, account_id, return_document_id, product_id, product_name, qty, unit_total, cost_price, line_total)
    VALUES (${tenantId}, ${accountId}, ${returnId}, ${prod1Id}, 'منتج اختبار قياسي', 1, 100, 50, 100)
  `.execute(db);
  await sql`
    INSERT INTO stock_movements (tenant_id, account_id, product_id, location_id, branch_id, movement_type, qty, before_qty, after_qty, reason, note, unit_cost, total_cost, reference_type, reference_id, created_by)
    VALUES (${tenantId}, ${accountId}, ${prod1Id}, ${loc1}, ${b1}, 'sales_return', 1, 13, 14, 'sales_return', '', 50, 50, 'return', ${returnId}, ${cashierUserId})
  `.execute(db);
  await sql`
    INSERT INTO customer_ledger (tenant_id, account_id, customer_id, entry_type, amount, balance_after, note, reference_type, reference_id, created_by)
    VALUES (${tenantId}, ${accountId}, ${custCreditId}, 'return', -100, 100, '', 'return', ${returnId}, ${cashierUserId})
  `.execute(db);
  await postJe({
    sourceType: 'sales_return',
    sourceId: returnId,
    dedupKey: `sales_return:${returnId}`,
    description: 'مرتجع مبيعات آجل',
    lines: [
      { accountId: accSalesRet, debit: 100, credit: 0 },
      { accountId: accAr, debit: 0, credit: 100, partnerType: 'customer', partnerId: custCreditId },
      { accountId: accInv, debit: 50, credit: 0 },
      { accountId: accCogs, debit: 0, credit: 50 },
    ],
  });

  // 13. Customer Cash Payment #1 inside shift: custCredit pays 50 cash (final AR balance = 200 - 100 - 50 = 50!)
  const custPayId = (
    await sql<{ id: number }>`
    INSERT INTO customer_payments (
      tenant_id, account_id, customer_id, amount, payment_channel, note, branch_id, location_id, created_by, created_at
    ) VALUES (
      ${tenantId}, ${accountId}, ${custCreditId}, 50, 'cash', 'تحصيل نقدي', ${b1}, ${loc1}, ${cashierUserId}, ${txnTime}
    ) RETURNING id
  `.execute(db)
  ).rows[0].id;
  await sql`
    INSERT INTO customer_ledger (tenant_id, account_id, customer_id, entry_type, amount, balance_after, note, reference_type, reference_id, created_by)
    VALUES (${tenantId}, ${accountId}, ${custCreditId}, 'payment', -50, 50, '', 'customer_payment', ${custPayId}, ${cashierUserId})
  `.execute(db);
  await sql`
    INSERT INTO treasury_transactions (tenant_id, account_id, txn_type, payment_channel, chart_account_id, amount, note, reference_type, reference_id, branch_id, location_id, created_by, created_at)
    VALUES (${tenantId}, ${accountId}, 'customer_payment', 'cash', ${accCash}, 50, '', 'customer_payment', ${custPayId}, ${b1}, ${loc1}, ${cashierUserId}, ${txnTime})
  `.execute(db);
  await postJe({
    sourceType: 'customer_payment',
    sourceId: custPayId,
    dedupKey: `customer_payment:${custPayId}`,
    description: 'تحصيل نقدي من عميل',
    lines: [
      { accountId: accCash, debit: 50, credit: 0 },
      { accountId: accAr, debit: 0, credit: 50, partnerType: 'customer', partnerId: custCreditId },
    ],
  });

  // 14. Safe Drop #1 (active, -150 from drawer to Safe 1111) + Safe Drop #2 (-100) REVERSED via request_key='reverse-tt-<id>'!
  const safeDrop1TtId = (
    await sql<{ id: number }>`
    INSERT INTO treasury_transactions (tenant_id, account_id, txn_type, payment_channel, chart_account_id, amount, note, reference_type, reference_id, branch_id, location_id, created_by, created_at)
    VALUES (${tenantId}, ${accountId}, 'safe_drop', 'cash', ${accSafe}, -150, '', 'cashier_shift', ${shiftId}, ${b1}, ${loc1}, ${cashierUserId}, ${txnTime}) RETURNING id
  `.execute(db)
  ).rows[0].id;
  await postJe({
    sourceType: 'cash_drawer_safe_drop',
    sourceId: safeDrop1TtId,
    description: 'ترحيل للخزينة الرئيسية',
    lines: [
      { accountId: accSafe, debit: 150, credit: 0 },
      { accountId: accCash, debit: 0, credit: 150 },
    ],
  });

  const safeDrop2TtId = (
    await sql<{ id: number }>`
    INSERT INTO treasury_transactions (tenant_id, account_id, txn_type, payment_channel, chart_account_id, amount, note, reference_type, reference_id, branch_id, location_id, created_by, created_at)
    VALUES (${tenantId}, ${accountId}, 'safe_drop', 'cash', ${accSafe}, -100, '', 'cashier_shift', ${shiftId}, ${b1}, ${loc1}, ${cashierUserId}, ${txnTime}) RETURNING id
  `.execute(db)
  ).rows[0].id;
  const safeDrop2JeId = await postJe({
    sourceType: 'cash_drawer_safe_drop',
    sourceId: safeDrop2TtId,
    description: 'ترحيل للخزينة الرئيسية',
    lines: [
      { accountId: accSafe, debit: 100, credit: 0 },
      { accountId: accCash, debit: 0, credit: 100 },
    ],
  });
  const safeDrop2RevJeId = await postJe({
    sourceType: 'cash_drawer_safe_drop_reversal',
    sourceId: safeDrop2TtId,
    reversalOf: safeDrop2JeId,
    description: 'عكس ترحيل للخزينة الرئيسية',
    lines: [
      { accountId: accCash, debit: 100, credit: 0 },
      { accountId: accSafe, debit: 0, credit: 100 },
    ],
  });
  await sql`UPDATE journal_entries SET reversed_by_entry_id = ${safeDrop2RevJeId} WHERE id = ${safeDrop2JeId}`.execute(
    db,
  );
  await sql`
    INSERT INTO treasury_transactions (tenant_id, account_id, txn_type, payment_channel, chart_account_id, amount, note, reference_type, reference_id, request_key, branch_id, location_id, created_by, created_at)
    VALUES (${tenantId}, ${accountId}, 'movement_reversal', 'cash', ${accSafe}, 100, '', 'cashier_shift', ${shiftId}, ${`reverse-tt-${safeDrop2TtId}`}, ${b1}, ${loc1}, ${cashierUserId}, ${txnTime})
  `.execute(db);

  // 15. Cashier Shift Variance Journal (Safeguard #2: partner_type='employee' + cashier_shift_variance -> users.id!)
  await postJe({
    sourceType: 'cashier_shift_variance',
    sourceId: shiftId,
    dedupKey: `cashier_shift_variance:${shiftId}`,
    description: 'عجز وردية كاشير',
    lines: [
      { accountId: accVar, debit: 10, credit: 0, partnerType: 'employee', partnerId: cashierUserId },
      { accountId: accCash, debit: 0, credit: 10 },
    ],
  });

  // 16. Treasury Transfer (Safe 1111 -> Bank 1120, 100) + Bank Statement (soft account_id = accBank)
  const ttTransferId = (
    await sql<{ id: number }>`
    INSERT INTO treasury_transfers (tenant_id, account_id, from_account_id, to_account_id, amount, note, request_key, created_by)
    VALUES (${tenantId}, ${accountId}, ${accSafe}, ${accBank}, 100, 'تحويل للبنك', 'tr-req-1', ${ownerUserId}) RETURNING id
  `.execute(db)
  ).rows[0].id;
  const ttTransferJeId = await postJe({
    sourceType: 'treasury_transfer',
    sourceId: ttTransferId,
    description: 'تحويل من الخزينة للبنك',
    lines: [
      { accountId: accBank, debit: 100, credit: 0 },
      { accountId: accSafe, debit: 0, credit: 100 },
    ],
  });
  await sql`UPDATE treasury_transfers SET journal_entry_id = ${ttTransferJeId} WHERE id = ${ttTransferId}`.execute(db);

  await sql`
    INSERT INTO bank_statements (tenant_id, account_id, statement_no, statement_date, starting_balance, ending_balance, status)
    VALUES (${tenantId}, ${accBank}, 'BS-261110-0001', '2026-11-10', 0, 200, 'reconciled')
  `.execute(db);

  // 17. PDC Cheque (receivable from custCashId -> Dr 1121 / Cr 1199 clearing so AR cache stays untouched, linked via dedup_key!)
  const chequeId = (
    await sql<{ id: number }>`
    INSERT INTO accounting_cheques (
      tenant_id, account_id, type, cheque_number, bank_name, partner_type, partner_id, partner_name,
      status, amount, base_amount, base_currency, exchange_rate, currency, issue_date, due_date, created_by
    ) VALUES (
      ${tenantId}, ${accPdc}, 'receivable', 'CHQ-9901', 'البنك الأهلي', 'customer', ${custCashId}, 'عميل نقدي',
      'received', 300, 300, 'EGP', 1, 'EGP', '2026-11-10', '2026-12-10', ${ownerUserId}
    ) RETURNING id
  `.execute(db)
  ).rows[0].id;
  const pdcJeId = await postJe({
    sourceType: 'pdc_cheque_receive',
    sourceId: chequeId,
    dedupKey: `pdc_cheque_receive:${chequeId}:1`,
    description: 'استلام شيك آجل',
    lines: [
      { accountId: accPdc, debit: 300, credit: 0 },
      { accountId: accClearing, debit: 0, credit: 300 },
    ],
  });
  await sql`UPDATE accounting_cheques SET journal_entry_id = ${pdcJeId} WHERE id = ${chequeId}`.execute(db);

  // 18. Stock Transfer (loc1 -> loc2, qty 2: paired -2/+2 movements -> net 0 global!)
  const stockTransferId = (
    await sql<{ id: number }>`
    INSERT INTO stock_transfers (tenant_id, account_id, doc_no, from_location_id, to_location_id, from_branch_id, to_branch_id, status, note, created_by)
    VALUES (${tenantId}, ${accountId}, 'ST-261110-0001', ${loc1}, ${loc2}, ${b1}, ${b2}, 'received', 'تحويل بين الفروع', ${ownerUserId}) RETURNING id
  `.execute(db)
  ).rows[0].id;
  await sql`
    INSERT INTO stock_movements (tenant_id, account_id, product_id, location_id, branch_id, movement_type, qty, before_qty, after_qty, reason, note, unit_cost, total_cost, reference_type, reference_id, created_by)
    VALUES
      (${tenantId}, ${accountId}, ${prod1Id}, ${loc1}, ${b1}, 'transfer_out', -2, 14, 12, 'transfer', '', 50, 100, 'stock_transfer', ${stockTransferId}, ${ownerUserId}),
      (${tenantId}, ${accountId}, ${prod1Id}, ${loc2}, ${b2}, 'transfer_in', 2, 12, 14, 'transfer', '', 50, 100, 'stock_transfer', ${stockTransferId}, ${ownerUserId})
  `.execute(db);

  // 19. Van Sales Trip + Van Store Visit (Safeguard #2: numeric account_id = 0!)
  const vanTripId = (
    await sql<{ id: number }>`
    INSERT INTO van_sales_trips (tenant_id, account_id, rep_id, van_location_id, source_warehouse_id, status)
    VALUES (${tenantId}, ${accountId}, ${repId}, ${loc2}, ${loc1}, 'settled') RETURNING id
  `.execute(db)
  ).rows[0].id;
  await sql`
    INSERT INTO van_store_visits (tenant_id, account_id, trip_id, rep_id, customer_id, check_in_at)
    VALUES (${tenantId}, 0, ${vanTripId}, ${repId}, ${custCreditId}, ${txnTime})
  `.execute(db);

  // 20. Ephemeral operation_executions row (must be skipped in remap, preserved in preserve)
  await sql`
    INSERT INTO operation_executions (tenant_id, account_id, idempotency_key, operation_type, status, request_hash, response_payload)
    VALUES (${tenantId}, ${accountId}, 'idem-electron-1', 'POST:/api/sales', 'committed', 'hash-1', ${JSON.stringify({ saleId: saleCashId })})
  `.execute(db);

  // Keep hrEmpId referenced so it also gets remapped cleanly
  assert.ok(hrEmpId > 0);

  return {
    branch1Id: b1,
    branch2Id: b2,
    loc1Id: loc1,
    loc2Id: loc2,
    ownerUserId,
    cashierUserId,
    cashAccId: accCash,
    safeAccId: accSafe,
    bankAccId: accBank,
    clearingAccId: accClearing,
    custCashId,
    custCreditId,
    suppId,
    prod1Id,
    saleCashId,
    saleCreditId,
    saleEditedId,
    returnId,
    shiftId,
    safeDrop2TtId,
    chequeId,
    bomId,
  };
}

async function seedExistingCloudTenants(db: Kysely<any>): Promise<{ existingCustId: number; zsAdminId: number }> {
  // Platform root tenant 'zs' + platform super_admin
  await sql`
    INSERT INTO tenants (id, slug, business_name, owner_name, owner_phone, status, trial_starts_at, trial_ends_at)
    VALUES ('zs', 'zs', 'Z-Systems Platform', 'SuperAdmin', '01018017523', 'active', now(), now() + interval '10 years')
    ON CONFLICT (id) DO NOTHING
  `.execute(db);
  const zsAdminId = (
    await sql<{ id: number }>`
    INSERT INTO users (tenant_id, account_id, username, display_name, password_hash, password_salt, role, is_active, permissions_json)
    VALUES ('zs', 'zs:main', 'zs', 'Platform Admin', '$2b$10$platformhash', 'psalt', 'super_admin', true, '["*"]') RETURNING id
  `.execute(db)
  ).rows[0].id;

  // Conflicting existing Cloud tenant occupying low IDs 1..10 across core tables to FORCE ID remapping!
  await sql`
    INSERT INTO tenants (id, slug, business_name, owner_name, owner_phone, plan_id, status, trial_starts_at, trial_ends_at)
    VALUES ('tenant-existing', 'existing-shop', 'منشأة سحابية قائمة', 'سالم', '01200000001', 'plan_pro', 'active', now(), now() + interval '1 year')
  `.execute(db);

  for (let i = 1; i <= 5; i += 1) {
    const bId = (
      await sql<{ id: number }>`
      INSERT INTO branches (tenant_id, account_id, name, code, is_active) VALUES ('tenant-existing', 'tenant-existing:main', ${`فرع قائم ${i}`}, ${`EX-B-${i}`}, true) RETURNING id
    `.execute(db)
    ).rows[0].id;
    await sql`
      INSERT INTO stock_locations (tenant_id, account_id, branch_id, name, code, location_type, is_active)
      VALUES ('tenant-existing', 'tenant-existing:main', ${bId}, ${`مخزن قائم ${i}`}, ${`EX-L-${i}`}, 'branch_stock', true)
    `.execute(db);
    await sql`
      INSERT INTO users (tenant_id, account_id, username, display_name, password_hash, password_salt, role, is_active, permissions_json, default_branch_id)
      VALUES ('tenant-existing', 'tenant-existing:main', ${`ex_user_${i}`}, ${`مستخدم قائم ${i}`}, '$2b$10$ex', 'ex', 'admin', true, '[]', ${bId})
    `.execute(db);
    await sql`
      INSERT INTO accounting_accounts (tenant_id, account_id, code, name_ar, name_en, account_type, account_group, normal_balance, is_active)
      VALUES ('tenant-existing', 'tenant-existing:main', ${`900${i}`}, ${`حساب قائم ${i}`}, ${`ExAcc ${i}`}, 'asset', 'assets', 'debit', true)
    `.execute(db);
    await sql`
      INSERT INTO products (tenant_id, account_id, name, barcode, retail_price, wholesale_price, cost_price, stock_qty, is_active)
      VALUES ('tenant-existing', 'tenant-existing:main', ${`صنف قائم ${i}`}, ${`EX-BC-${i}`}, 50, 45, 25, 0, true)
    `.execute(db);
  }
  const existingCustId = (
    await sql<{ id: number }>`
    INSERT INTO customers (tenant_id, account_id, name, phone, balance, portal_token)
    VALUES ('tenant-existing', 'tenant-existing:main', 'عميل منشأة أخرى', '01500000001', 0, 'portal-tok-cash-1') RETURNING id
  `.execute(db)
  ).rows[0].id;

  // Seed a ZATCA EGS unit on tenant-existing to test Safeguard #4 sensitive unique conflict later!
  await sql`
    INSERT INTO zatca_egs_units (tenant_id, device_uuid, device_name, private_key_pem, public_key_pem, status, last_invoice_hash, environment)
    VALUES ('tenant-existing', 'EGS-UUID-SHARED-9999', 'جهاز قائم', 'PRIV-KEY', 'PUB-KEY', 'production_active', 'HASH-0', 'sandbox')
  `.execute(db);

  return { existingCustId, zsAdminId };
}

async function run(): Promise<void> {
  console.log('Booting full 456-migration PGlite template...');
  const templateDump = await createMigratedTemplateDump();

  const electron = await cloneFromTemplate(templateDump);
  const cloud = await cloneFromTemplate(templateDump);
  const electron2 = await cloneFromTemplate(templateDump);

  try {
    // ── STEP 1: Seed realistic Electron tenant & verify 0 drifts BEFORE export ──
    const src = await seedRealisticElectronTenant(electron.db);
    const preExportIntegrity = await inspectAccountingIntegrity(electron.db, 'default');
    assertZeroDrifts('Pre-export Electron tenant', preExportIntegrity);

    const preTamper = await verifyTamperAuditHashChain(electron.db, 'default');
    assert.equal(preTamper.isValid, true, `Pre-export tamper chain must be valid: ${preTamper.violationReason}`);
    assert.ok(
      preTamper.totalRecords > 0,
      `Expected real Postgres triggers to populate tamper_audit_logs, got ${preTamper.totalRecords}`,
    );
    console.log(
      `  [1/6] Electron seed verified: 0 drifts across ${preExportIntegrity.checks.length} checks, ${preTamper.totalRecords} tamper audit rows`,
    );

    // ── STEP 2: Direction 1 — Upgrade Electron Offline -> SaaS Cloud (FORCED ID REMAPPING) ──
    const { existingCustId, zsAdminId } = await seedExistingCloudTenants(cloud.db);
    const exportPass = 'E2E-Transfer-Secret#2026';
    const { buffer: encryptedElectronPkg } = await exportTenantPackage(electron.db, 'default', {
      source: 'desktop:ELECTRON-PC-01',
      allocateOfflineBlock: false,
      passphrase: exportPass,
    });

    // Wrong passphrase must fail closed
    assert.throws(
      () => resolveTenantPackage(encryptedElectronPkg, { passphrase: 'wrong-passphrase' }),
      /passphrase/i,
      'Wrong GCM passphrase must be rejected',
    );
    const { packageBuffer: plainElectronPkg } = resolveTenantPackage(encryptedElectronPkg, { passphrase: exportPass });

    // Corrupted byte must fail SHA-256 / gzip integrity check
    const corruptedPkg = Buffer.from(plainElectronPkg);
    corruptedPkg[Math.floor(corruptedPkg.length / 2)] ^= 0xff;
    await assert.rejects(
      () =>
        previewTenantPackage(cloud.db, corruptedPkg, {
          tenantId: '__new_tenant_preview__',
          mode: 'cloud',
          allowTenantMismatch: true,
        }),
      (err: any) =>
        err instanceof TenantPackageError && (err.code === 'PACKAGE_INVALID' || err.code === 'PACKAGE_CORRUPT'),
      'Corrupted .zsbak bytes must be rejected',
    );

    // Dry-run preview on Cloud MUST detect collisions and recommend 'remap'
    const preview1 = await previewTenantPackage(cloud.db, plainElectronPkg, {
      tenantId: '__new_tenant_preview__',
      mode: 'cloud',
      allowTenantMismatch: true,
    });
    assert.equal(
      preview1.recommendedStrategy,
      'remap',
      'Cloud preview must auto-detect ID collisions and recommend remap',
    );
    assert.ok(
      preview1.collidingTables.length >= 3,
      `Expected multiple colliding tables, got ${preview1.collidingTables.join(', ')}`,
    );
    assert.equal(preview1.canImport, true);
    assert.equal(preview1.sensitiveConflicts.length, 0);

    // Atomic tenant creation + import (with platform billing row authored by zsAdminId!)
    const cloudTenantId = 'shop-migrated';
    const report1 = await importTenantPackage(cloud.db, plainElectronPkg, {
      tenantId: cloudTenantId,
      accountId: `${cloudTenantId}:main`,
      mode: 'cloud',
      allowTenantMismatch: true,
      allowTenantPlanUpdate: true,
      strategy: 'auto',
      accountingIntegrity: (trx, tid) => inspectAccountingIntegrity(trx as any, tid),
      beforeImport: async (trx, manifest) => {
        await sql`
          INSERT INTO tenants (id, slug, business_name, owner_name, owner_phone, activity_type, plan_id, extra_features, country_code, status, trial_starts_at, trial_ends_at, activated_at)
          VALUES (${cloudTenantId}, 'shop-migrated', ${manifest.tenant.businessName}, ${manifest.tenant.ownerName}, ${manifest.tenant.ownerPhone}, ${manifest.tenant.activityType}, 'plan_pro', '["van_sales"]'::jsonb, 'EG', 'active', now(), now() + interval '1 year', now())
        `.execute(trx);
        // Platform billing payment authored by zs super_admin (tests platform-actor FK exception!)
        const subPlan = (await sql<{ id: number }>`SELECT id FROM saas_plans ORDER BY id ASC LIMIT 1`.execute(trx))
          .rows[0];
        if (subPlan) {
          const subId = (
            await sql<{ id: number }>`
            INSERT INTO tenant_subscriptions (tenant_id, plan_id, status, starts_at, ends_at, grace_ends_at, auto_renew)
            VALUES (${cloudTenantId}, ${subPlan.id}, 'active', now(), now() + interval '1 year', now() + interval '1 year 7 days', false) RETURNING id
          `.execute(trx)
          ).rows[0].id;
          await sql`
            INSERT INTO tenant_subscription_payments (tenant_id, subscription_id, amount, currency, method, paid_at, created_by)
            VALUES (${cloudTenantId}, ${subId}, 1000, 'EGP', 'cash', now(), ${zsAdminId})
          `.execute(trx);
        }
      },
    });

    assert.equal(report1.strategyUsed, 'remap');
    assert.equal(report1.integrity.passed, true, 'Post-import integrity gate must report 0 drifts');
    assert.equal(report1.integrity.tamperChain.isValid, true, 'Rebuilt tamper_audit_logs chain must be 100% valid');

    // Verify independent full AccountingIntegrityService check & tamper audit check on Cloud
    const cloudIntegrity = await inspectAccountingIntegrity(cloud.db, cloudTenantId);
    assertZeroDrifts('Direction 1 (Electron -> Cloud remap)', cloudIntegrity);
    const cloudTamper = await verifyTamperAuditHashChain(cloud.db, cloudTenantId);
    assert.equal(cloudTamper.isValid, true, `Cloud tamper chain invalid: ${cloudTamper.violationReason}`);
    assert.equal(cloudTamper.totalRecords, preTamper.totalRecords, 'All tamper_audit_logs rows must migrate intact');

    // Verify REAL ID remapping happened across core tables & soft references
    const migratedSales = (
      await sql<{ id: number; doc_no: string }>`
      SELECT id, doc_no FROM sales WHERE tenant_id = ${cloudTenantId} ORDER BY doc_no
    `.execute(cloud.db)
    ).rows;
    assert.equal(migratedSales.length, 3);
    const newSaleCashId = migratedSales.find((s) => s.doc_no === 'INV-261110-0001')!.id;
    const newSaleCreditId = migratedSales.find((s) => s.doc_no === 'INV-261110-0002')!.id;
    const newSaleEditedId = migratedSales.find((s) => s.doc_no === 'INV-261110-0003')!.id;

    // Verify dedup_key, request_key, settings IDs, soft account_ids, employee partner_id, child BOM lines, user sanitization!
    const saleDedup = (
      await sql<{ source_id: number; dedup_key: string }>`
      SELECT source_id, dedup_key FROM journal_entries WHERE tenant_id = ${cloudTenantId} AND source_type = 'sale' AND source_id = ${newSaleCashId}
    `.execute(cloud.db)
    ).rows[0];
    assert.equal(
      saleDedup.dedup_key,
      `sale:${newSaleCashId}`,
      'journal_entries.dedup_key must reflect remapped sale.id',
    );

    const newCheque = (
      await sql<{ id: number; journal_entry_id: number }>`
      SELECT id, journal_entry_id FROM accounting_cheques WHERE tenant_id = ${cloudTenantId}
    `.execute(cloud.db)
    ).rows[0];
    const pdcJe = (
      await sql<{ source_id: number; dedup_key: string }>`
      SELECT source_id, dedup_key FROM journal_entries WHERE tenant_id = ${cloudTenantId} AND id = ${newCheque.journal_entry_id}
    `.execute(cloud.db)
    ).rows[0];
    assert.equal(pdcJe.source_id, newCheque.id);
    assert.equal(pdcJe.dedup_key, `pdc_cheque_receive:${newCheque.id}:1`);

    const revSafeDropTt = (
      await sql<{ request_key: string }>`
      SELECT request_key FROM treasury_transactions WHERE tenant_id = ${cloudTenantId} AND txn_type = 'movement_reversal'
    `.execute(cloud.db)
    ).rows[0];
    const matchingOrigSafeDrop = (
      await sql<{ id: number }>`
      SELECT id FROM treasury_transactions WHERE tenant_id = ${cloudTenantId} AND txn_type = 'safe_drop' AND amount = -100
    `.execute(cloud.db)
    ).rows[0];
    assert.equal(
      revSafeDropTt.request_key,
      `reverse-tt-${matchingOrigSafeDrop.id}`,
      'treasury request_key reverse-tt-<id> must remap',
    );

    // Safeguard #2: cashier_shift_variance partner_id points to remapped cashier users.id!
    const migratedUsers = (
      await sql<{ id: number; username: string; role: string }>`
      SELECT id, username, role FROM users WHERE tenant_id = ${cloudTenantId} ORDER BY id
    `.execute(cloud.db)
    ).rows;
    assert.ok(
      migratedUsers.every((u) => u.role !== 'super_admin'),
      'super_admin MUST downgrade to admin on Cloud',
    );
    assert.ok(
      migratedUsers.every((u) => u.username.toLowerCase() !== 'zs'),
      'reserved username zs MUST rename on Cloud',
    );
    const newCashier = migratedUsers.find((u) => u.username === 'cashier1')!;
    assert.notEqual(
      newCashier.id,
      src.cashierUserId,
      'Cashier user ID must have been remapped away from existing tenant IDs',
    );
    const varianceLine = (
      await sql<{ partner_id: number }>`
      SELECT l.partner_id FROM journal_entry_lines l
      JOIN journal_entries j ON j.id = l.journal_entry_id
      WHERE l.tenant_id = ${cloudTenantId} AND j.source_type = 'cashier_shift_variance' AND l.partner_type = 'employee'
    `.execute(cloud.db)
    ).rows[0];
    assert.equal(
      varianceLine.partner_id,
      newCashier.id,
      'cashier_shift_variance employee partner_id must point to remapped users.id',
    );

    // Settings IDs remapped + desktop-local keys stripped + portal_token collision regenerated
    const migratedSettings = new Map(
      (
        await sql<{
          key: string;
          value: string;
        }>`SELECT key, value FROM settings WHERE tenant_id = ${cloudTenantId}`.execute(cloud.db)
      ).rows.map((r) => [r.key, r.value]),
    );
    assert.equal(migratedSettings.has('activation.license'), false, 'activation.license must never leak to Cloud');
    assert.equal(migratedSettings.has('backupFolderPath'), false, 'backupFolderPath must never leak to Cloud');
    const newBranches = (
      await sql<{ id: number; name: string }>`SELECT id, name FROM branches WHERE tenant_id = ${cloudTenantId}`.execute(
        cloud.db,
      )
    ).rows;
    const newMainBranch = newBranches.find((b) => b.name === 'الفرع الرئيسي')!;
    assert.notEqual(newMainBranch.id, src.branch1Id, 'Branch ID must be remapped');
    assert.equal(
      JSON.parse(migratedSettings.get('primaryBranchId')!),
      String(newMainBranch.id),
      'settings.primaryBranchId must remap',
    );

    // Collided portal_token on custCash regenerated (never clobbers existing tenant's token!)
    const migratedCashCust = (
      await sql<{ id: number; portal_token: string }>`
      SELECT id, portal_token FROM customers WHERE tenant_id = ${cloudTenantId} AND name = 'عميل نقدي'
    `.execute(cloud.db)
    ).rows[0];
    assert.notEqual(migratedCashCust.portal_token, 'portal-tok-cash-1', 'Collided portal_token must be regenerated');

    // Multi-hop child table without tenant_id migrated intact!
    const migratedBomLines = (
      await sql<{ cnt: number }>`
      SELECT count(*)::int AS cnt FROM manufacturing_bom_lines l
      JOIN manufacturing_boms b ON b.id = l.bom_id
      WHERE b.tenant_id = ${cloudTenantId}
    `.execute(cloud.db)
    ).rows[0].cnt;
    assert.equal(migratedBomLines, 1, 'manufacturing_bom_lines must migrate with remapped bom_id');

    // operation_executions skipped in remap, user_mfa cleared
    const opCountCloud = (
      await sql<{
        cnt: number;
      }>`SELECT count(*)::int AS cnt FROM operation_executions WHERE tenant_id = ${cloudTenantId}`.execute(cloud.db)
    ).rows[0].cnt;
    assert.equal(opCountCloud, 0, 'operation_executions must be skipped in remap mode');
    const mfaCountCloud = (
      await sql<{ cnt: number }>`SELECT count(*)::int AS cnt FROM user_mfa WHERE tenant_id = ${cloudTenantId}`.execute(
        cloud.db,
      )
    ).rows[0].cnt;
    assert.equal(mfaCountCloud, 0, 'user_mfa must be cleared on cross-env transfer');

    // Existing Cloud tenant completely untouched!
    const exCustStillThere = (
      await sql<{ name: string; portal_token: string }>`
      SELECT name, portal_token FROM customers WHERE id = ${existingCustId} AND tenant_id = 'tenant-existing'
    `.execute(cloud.db)
    ).rows[0];
    assert.equal(exCustStillThere.name, 'عميل منشأة أخرى');
    assert.equal(exCustStillThere.portal_token, 'portal-tok-cash-1');
    console.log(
      `  [2/6] Direction 1 (Electron -> Cloud remap) PASSED: 0 drifts, IDs remapped (${src.branch1Id}->${newMainBranch.id}, ${src.cashierUserId}->${newCashier.id}), tamper chain 100% valid`,
    );

    // ── STEP 3: Safeguard #1 — Cloud Self-Import MUST NOT escalate plan_id or extra_features ──
    const { buffer: cloudSelfPkg } = await exportTenantPackage(cloud.db, cloudTenantId, {
      source: 'cloud:vps-1',
      allocateOfflineBlock: true,
    });
    // Downgrade tenant plan on Cloud AFTER export; re-importing older pro package with allowTenantPlanUpdate=false must keep plan_basic!
    await sql`UPDATE tenants SET plan_id = 'plan_basic', extra_features = '[]'::jsonb WHERE id = ${cloudTenantId}`.execute(
      cloud.db,
    );
    await importTenantPackage(cloud.db, cloudSelfPkg, {
      tenantId: cloudTenantId,
      accountId: `${cloudTenantId}:main`,
      mode: 'cloud',
      allowTenantMismatch: false,
      allowTenantPlanUpdate: false,
      accountingIntegrity: (trx, tid) => inspectAccountingIntegrity(trx as any, tid),
    });
    const planAfterSelfImport = (
      await sql<{ plan_id: string }>`SELECT plan_id FROM tenants WHERE id = ${cloudTenantId}`.execute(cloud.db)
    ).rows[0].plan_id;
    assert.equal(
      planAfterSelfImport,
      'plan_basic',
      'Safeguard #1: Cloud self-import MUST NEVER overwrite tenants.plan_id',
    );
    // Restore plan_pro for Direction 2 verification
    await sql`UPDATE tenants SET plan_id = 'plan_pro', extra_features = '["van_sales"]'::jsonb WHERE id = ${cloudTenantId}`.execute(
      cloud.db,
    );
    console.log('  [3/6] Safeguard #1 (Cloud plan_id immunity on self-import) PASSED');

    // ── STEP 4: Direction 2 — Transfer SaaS Cloud -> Fresh Activated Electron Offline ──
    // Seed local desktop activation license on electron2Db BEFORE import — MUST survive!
    await sql`
      INSERT INTO tenants (id, slug, business_name, owner_name, owner_phone, status, trial_starts_at, trial_ends_at)
      VALUES ('default', 'default', 'Local', '', '', 'active', now(), now() + interval '10 years')
      ON CONFLICT (id) DO NOTHING
    `.execute(electron2.db);
    await sql`
      INSERT INTO settings (tenant_id, account_id, key, value)
      VALUES ('default', 'default:main', 'activation.license', '{"machineId":"HW-ELECTRON-99","signature":"sig-valid"}')
      ON CONFLICT (tenant_id, key) DO UPDATE SET value = excluded.value
    `.execute(electron2.db);

    const { buffer: cloudExportForDesktop, manifest: cloudManifest } = await exportTenantPackage(
      cloud.db,
      cloudTenantId,
      {
        source: 'cloud:vps-1',
        allocateOfflineBlock: true,
      },
    );
    assert.ok(cloudManifest.offlineIdBlock && cloudManifest.offlineIdBlock.start >= RESERVED_OFFLINE_ID_BASE);

    // The desktop leg runs under the desktop runtime: on a Cloud runner (APP_MODE=CLOUD_SAAS)
    // the 'default' tenant id is a protected platform tenant, which only applies to Cloud.
    const prevAppMode = process.env.APP_MODE;
    process.env.APP_MODE = 'SELF_CONTAINED';
    let report2: Awaited<ReturnType<typeof importTenantPackage>>;
    try {
      report2 = await importTenantPackage(electron2.db, cloudExportForDesktop, {
        tenantId: 'default',
        accountId: 'default:main',
        mode: 'desktop',
        accountingIntegrity: (trx, tid) => inspectAccountingIntegrity(trx as any, tid),
      });
    } finally {
      if (prevAppMode === undefined) delete process.env.APP_MODE;
      else process.env.APP_MODE = prevAppMode;
    }
    assert.equal(report2.strategyUsed, 'preserve', 'Cloud -> fresh Electron must use fast preserve strategy');
    assert.equal(report2.integrity.passed, true);
    assert.equal(report2.integrity.tamperChain.isValid, true);

    const electron2Integrity = await inspectAccountingIntegrity(electron2.db, 'default');
    assertZeroDrifts('Direction 2 (Cloud -> Electron preserve)', electron2Integrity);
    const electron2Tamper = await verifyTamperAuditHashChain(electron2.db, 'default');
    assert.equal(electron2Tamper.isValid, true);

    // Local activation.license MUST survive intact, AND plan_id MUST carry to Desktop!
    const preservedLic = (
      await sql<{ value: string }>`
      SELECT value FROM settings WHERE tenant_id = 'default' AND key = 'activation.license'
    `.execute(electron2.db)
    ).rows[0]?.value;
    assert.equal(
      preservedLic,
      '{"machineId":"HW-ELECTRON-99","signature":"sig-valid"}',
      'Desktop activation.license MUST be preserved',
    );
    const desktopTenantRow = (
      await sql<{ plan_id: string }>`SELECT plan_id FROM tenants WHERE id = 'default'`.execute(electron2.db)
    ).rows[0];
    assert.equal(
      desktopTenantRow.plan_id,
      'plan_ultimate',
      'Manifest plan is ignored without super-admin apply flag (Core Pack 4); desktop keeps its existing plan',
    );

    // Verify IDs byte-identical to Cloud
    const desktopSaleCash = (
      await sql<{ id: number }>`
      SELECT id FROM sales WHERE tenant_id = 'default' AND doc_no = 'INV-261110-0001'
    `.execute(electron2.db)
    ).rows[0].id;
    assert.equal(desktopSaleCash, newSaleCashId, 'Cloud -> Electron preserve must keep exact IDs');
    console.log(
      '  [4/6] Direction 2 (Cloud -> Electron preserve) PASSED: 0 drifts, activation.license & plan_id intact',
    );

    // ── STEP 5: Return Leg — New Offline Record on Electron (>= 1,000,000,000) -> Back to Cloud ──
    const offlineCustId = (
      await sql<{ id: number }>`
      INSERT INTO customers (tenant_id, account_id, name, phone, balance)
      VALUES ('default', 'default:main', 'عميل أضيف أوفلاين', '01999999999', 0) RETURNING id
    `.execute(electron2.db)
    ).rows[0].id;
    assert.ok(
      offlineCustId >= RESERVED_OFFLINE_ID_BASE,
      `Offline ID must be in reserved block >= 1e9, got ${offlineCustId}`,
    );

    const { buffer: returnPkg } = await exportTenantPackage(electron2.db, 'default', {
      source: 'desktop:ELECTRON-2',
      allocateOfflineBlock: false,
    });
    const report3 = await importTenantPackage(cloud.db, returnPkg, {
      tenantId: cloudTenantId,
      accountId: `${cloudTenantId}:main`,
      mode: 'cloud',
      allowTenantMismatch: false, // origin matches cloudTenantId!
      allowTenantPlanUpdate: false,
      accountingIntegrity: (trx, tid) => inspectAccountingIntegrity(trx as any, tid),
    });
    assert.equal(report3.strategyUsed, 'preserve', 'Return leg with offlineIdBlock must use preserve');
    const returnedCust = (
      await sql<{ id: number; name: string }>`
      SELECT id, name FROM customers WHERE tenant_id = ${cloudTenantId} AND id = ${offlineCustId}
    `.execute(cloud.db)
    ).rows[0];
    assert.equal(returnedCust?.name, 'عميل أضيف أوفلاين');

    // Cloud sequence MUST remain below 1,000,000,000!
    const nextCloudCustId = (
      await sql<{ id: number }>`
      INSERT INTO customers (tenant_id, account_id, name, phone, balance)
      VALUES ('tenant-existing', 'tenant-existing:main', 'عميل سحابي جديد', '01555555555', 0) RETURNING id
    `.execute(cloud.db)
    ).rows[0].id;
    assert.ok(
      nextCloudCustId < RESERVED_OFFLINE_ID_BASE,
      `Cloud sequence polluted into offline range: ${nextCloudCustId}`,
    );
    assertZeroDrifts(
      'Return leg (Electron offline -> Cloud)',
      await inspectAccountingIntegrity(cloud.db, cloudTenantId),
    );
    console.log(
      `  [5/6] Return leg (Electron offline id=${offlineCustId} -> Cloud preserve) PASSED: 0 drifts, Cloud seq=${nextCloudCustId} < 1e9`,
    );

    // ── STEP 6: Fail-Closed Negative Cases ──
    // 6a. Protected platform tenant 'zs' MUST be rejected
    await assert.rejects(
      () =>
        importTenantPackage(cloud.db, plainElectronPkg, {
          tenantId: 'zs',
          accountId: 'zs:main',
          mode: 'cloud',
          allowTenantMismatch: true,
        }),
      (e: any) => e instanceof TenantPackageError && e.code === 'TENANT_MISMATCH',
      'Platform tenant zs must always reject import',
    );

    // Helper to tamper manifest/lines of a valid package and re-checksum it so it reaches target stage
    function mutatePackage(
      pkg: Buffer,
      mutate: (manifest: any, lines: string[]) => { manifest: any; lines: string[] },
    ): Buffer {
      const text = zlib.gunzipSync(pkg).toString('utf8');
      const allLines = text.split('\n').filter((l) => l.length > 0);
      const firstTab = allLines[0].indexOf('\t');
      const header = allLines[0].slice(0, firstTab);
      const manifest = JSON.parse(allLines[0].slice(firstTab + 1));
      const next = mutate(manifest, allLines.slice(1));
      delete next.manifest.packageSha256;
      for (const t of Object.values(next.manifest.tables) as any[]) delete t.sha256;
      return zlib.gzipSync(
        Buffer.from([`${header}\t${JSON.stringify(next.manifest)}`, ...next.lines].join('\n'), 'utf8'),
      );
    }

    // 6b. Empty migration.latest -> PACKAGE_INVALID_MIGRATION
    const emptyMigPkg = mutatePackage(plainElectronPkg, (m, lines) => ({
      manifest: { ...m, migration: { latest: '', count: 0 } },
      lines,
    }));
    await assert.rejects(
      () =>
        importTenantPackage(cloud.db, emptyMigPkg, {
          tenantId: cloudTenantId,
          accountId: `${cloudTenantId}:main`,
          mode: 'cloud',
          allowTenantMismatch: true,
        }),
      (e: any) => e instanceof TenantPackageError && e.code === 'PACKAGE_INVALID_MIGRATION',
      'Empty migration.latest must be rejected',
    );

    // 6c. Newer migration -> PACKAGE_NEWER_THAN_APP
    const newerMigPkg = mutatePackage(plainElectronPkg, (m, lines) => ({
      manifest: { ...m, migration: { latest: '9999999999999_future_migration', count: 999 } },
      lines,
    }));
    await assert.rejects(
      () =>
        importTenantPackage(cloud.db, newerMigPkg, {
          tenantId: cloudTenantId,
          accountId: `${cloudTenantId}:main`,
          mode: 'cloud',
          allowTenantMismatch: true,
        }),
      (e: any) => e instanceof TenantPackageError && e.code === 'PACKAGE_NEWER_THAN_APP',
      'Newer schema package must be rejected',
    );

    // 6d. Unregistered polymorphic source_type in remap -> UNREGISTERED_POLYMORPHIC_TYPE + full rollback
    const alienSourcePkg = mutatePackage(plainElectronPkg, (m, lines) => ({
      manifest: m,
      lines: lines.map((l) => {
        if (!l.startsWith('journal_entries\t')) return l;
        const rows = JSON.parse(l.slice('journal_entries\t'.length));
        for (const r of rows) {
          if (r.source_type === 'sale') r.source_type = 'alien_unregistered_src';
        }
        return `journal_entries\t${JSON.stringify(rows)}`;
      }),
    }));
    await assert.rejects(
      () =>
        importTenantPackage(cloud.db, alienSourcePkg, {
          tenantId: cloudTenantId,
          accountId: `${cloudTenantId}:main`,
          mode: 'cloud',
          allowTenantMismatch: true,
          strategy: 'remap',
        }),
      (e: any) => e instanceof TenantPackageError && e.code === 'UNREGISTERED_POLYMORPHIC_TYPE',
      'Unregistered source_type must fail closed in remap mode',
    );

    // 6e. Safeguard #4: Sensitive global unique conflict on zatca_egs_units.device_uuid -> SENSITIVE_UNIQUE_CONFLICT
    const hasEgs = (
      await sql<{
        ok: boolean;
      }>`SELECT exists(SELECT 1 FROM zatca_egs_units WHERE device_uuid = 'EGS-UUID-SHARED-9999') AS ok`.execute(
        cloud.db,
      )
    ).rows[0]?.ok;
    assert.equal(hasEgs, true, 'ZATCA EGS unit seed on tenant-existing must exist');
    await sql`
      INSERT INTO zatca_egs_units (tenant_id, device_uuid, device_name, private_key_pem, public_key_pem, status, last_invoice_hash, environment)
      VALUES ('default', 'EGS-UUID-SHARED-9999', 'جهاز مكرر', 'PRIV-KEY-2', 'PUB-KEY-2', 'production_active', 'HASH-0', 'sandbox')
    `.execute(electron.db);
    const { buffer: conflictPkg } = await exportTenantPackage(electron.db, 'default', {
      source: 'desktop:dup',
      allocateOfflineBlock: false,
    });
    const conflictPreview = await previewTenantPackage(cloud.db, conflictPkg, {
      tenantId: cloudTenantId,
      mode: 'cloud',
      allowTenantMismatch: true,
    });
    assert.equal(conflictPreview.canImport, false, 'Sensitive unique conflict must block preview canImport');
    assert.ok(
      conflictPreview.sensitiveConflicts.some((c) => c.table === 'zatca_egs_units' && c.column === 'device_uuid'),
    );
    await assert.rejects(
      () =>
        importTenantPackage(cloud.db, conflictPkg, {
          tenantId: cloudTenantId,
          accountId: `${cloudTenantId}:main`,
          mode: 'cloud',
          allowTenantMismatch: true,
        }),
      (e: any) => e instanceof TenantPackageError && e.code === 'SENSITIVE_UNIQUE_CONFLICT',
      'Sensitive unique conflict must abort import instead of silently mutating device_uuid',
    );

    // 6f. Injected accounting drift -> INTEGRITY_CHECK_FAILED + full rollback (existing rows survive untouched!)
    const driftedPkg = mutatePackage(plainElectronPkg, (m, lines) => ({
      manifest: m,
      lines: lines.map((l) => {
        if (!l.startsWith('customers\t')) return l;
        const rows = JSON.parse(l.slice('customers\t'.length));
        rows[0].balance = '999999.00'; // artificial CUSTOMER_LEDGER_CACHE & CUSTOMER_GL_SUBLEDGER drift!
        return `customers\t${JSON.stringify(rows)}`;
      }),
    }));
    await assert.rejects(
      () =>
        importTenantPackage(cloud.db, driftedPkg, {
          tenantId: cloudTenantId,
          accountId: `${cloudTenantId}:main`,
          mode: 'cloud',
          allowTenantMismatch: true,
          accountingIntegrity: (trx, tid) => inspectAccountingIntegrity(trx as any, tid),
        }),
      (e: any) => e instanceof TenantPackageError && e.code === 'INTEGRITY_CHECK_FAILED',
      'Injected accounting drift must fail post-import integrity gate and rollback',
    );
    // Confirm rollback left cloudTenantId completely intact (offline customer still present, 0 drifts!)
    const afterRollbackCust = (
      await sql<{ name: string }>`
      SELECT name FROM customers WHERE tenant_id = ${cloudTenantId} AND id = ${offlineCustId}
    `.execute(cloud.db)
    ).rows[0];
    assert.equal(
      afterRollbackCust?.name,
      'عميل أضيف أوفلاين',
      'Failed import must rollback cleanly without losing existing data',
    );
    assertZeroDrifts('Post-rollback Cloud tenant', await inspectAccountingIntegrity(cloud.db, cloudTenantId));

    // Prevent unused local warnings
    assert.ok(newSaleCreditId > 0 && newSaleEditedId > 0 && src.returnId > 0 && src.bomId > 0 && src.safeDrop2TtId > 0);
    console.log('  [6/6] All 7 fail-closed negative cases & rollback safety PASSED');
    console.log('tenant-transfer-roundtrip-e2e.spec: FULL BIDIRECTIONAL ROUND-TRIP 100% PASSED (0 DRIFTS BOTH WAYS)');
  } finally {
    await electron.db.destroy();
    await cloud.db.destroy();
    await electron2.db.destroy();
  }
}

run()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });

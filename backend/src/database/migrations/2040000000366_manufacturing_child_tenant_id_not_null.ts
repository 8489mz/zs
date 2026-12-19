import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000366: tenant_id on manufacturing child tables
 * (Core Pack 3 Axis 5).
 *
 * manufacturing_bom_lines and manufacturing_wo_consumptions were the
 * last operational child tables without their own tenant_id — every
 * read had to join the parent to prove ownership, and any query that
 * forgot the join crossed tenants. This migration:
 *   1. adds tenant_id (nullable) to both, account_id to consumptions
 *      (database.types.ts already declared both on consumptions);
 *   2. backfills from the parent (manufacturing_boms /
 *      manufacturing_work_orders);
 *   3. reconciles row counts before/after and asserts zero NULLs
 *      remain (AGENTS.md §13 — fail loudly, never swallow);
 *   4. SET NOT NULL + tenant-leading indexes.
 *
 * Production-data risk: legacy parents created before tenant scoping
 * can carry tenant_id = '' (the column default). Their children
 * backfill to '' — NOT NULL is satisfied, but those rows stay
 * invisible to tenant-filtered reads exactly as they are today via
 * the parent join. No rows are deleted or reassigned here; repairing
 * '' parents is an operator decision, not a migration guess.
 * Orphan children cannot exist (FK ON DELETE CASCADE to the parent).
 */

async function tableExists(db: Kysely<unknown>, table: string): Promise<boolean> {
  const result = await sql<{ ok: boolean }>`SELECT to_regclass(${'public.' + table}) IS NOT NULL AS ok`.execute(db);
  return Boolean(result.rows[0]?.ok);
}

async function rowCount(db: Kysely<unknown>, table: string): Promise<number> {
  const result = await sql<{ cnt: string }>`SELECT COUNT(*)::text AS cnt FROM ${sql.table(table)}`.execute(db);
  return Number(result.rows[0]?.cnt || 0);
}

async function nullTenantCount(db: Kysely<unknown>, table: string): Promise<number> {
  const result = await sql<{ cnt: string }>`
    SELECT COUNT(*)::text AS cnt FROM ${sql.table(table)} WHERE tenant_id IS NULL
  `.execute(db);
  return Number(result.rows[0]?.cnt || 0);
}

export const migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    if (await tableExists(db, 'manufacturing_bom_lines')) {
      const before = await rowCount(db, 'manufacturing_bom_lines');
      await sql`ALTER TABLE manufacturing_bom_lines ADD COLUMN IF NOT EXISTS tenant_id TEXT`.execute(db);
      if (await tableExists(db, 'manufacturing_boms')) {
        await sql`
          UPDATE manufacturing_bom_lines l
          SET tenant_id = b.tenant_id
          FROM manufacturing_boms b
          WHERE b.id = l.bom_id AND l.tenant_id IS NULL
        `.execute(db);
      }
      const nulls = await nullTenantCount(db, 'manufacturing_bom_lines');
      if (nulls > 0) {
        throw new Error(
          `manufacturing_bom_lines backfill left ${nulls} row(s) with NULL tenant_id ` +
            '(parent BOM missing). Resolve the orphans, then re-run migrations.',
        );
      }
      const after = await rowCount(db, 'manufacturing_bom_lines');
      if (after !== before) {
        throw new Error(`manufacturing_bom_lines row count changed during backfill: ${before} -> ${after}`);
      }
      await sql`ALTER TABLE manufacturing_bom_lines ALTER COLUMN tenant_id SET NOT NULL`.execute(db);
      await sql`
        CREATE INDEX IF NOT EXISTS idx_mfg_bom_lines_tenant_bom
        ON manufacturing_bom_lines (tenant_id, bom_id)
      `.execute(db);
    }

    if (await tableExists(db, 'manufacturing_wo_consumptions')) {
      const before = await rowCount(db, 'manufacturing_wo_consumptions');
      await sql`ALTER TABLE manufacturing_wo_consumptions ADD COLUMN IF NOT EXISTS tenant_id TEXT`.execute(db);
      await sql`ALTER TABLE manufacturing_wo_consumptions ADD COLUMN IF NOT EXISTS account_id TEXT`.execute(db);
      if (await tableExists(db, 'manufacturing_work_orders')) {
        await sql`
          UPDATE manufacturing_wo_consumptions c
          SET tenant_id = wo.tenant_id,
              account_id = COALESCE(c.account_id, wo.account_id)
          FROM manufacturing_work_orders wo
          WHERE wo.id = c.work_order_id AND c.tenant_id IS NULL
        `.execute(db);
      }
      const nulls = await nullTenantCount(db, 'manufacturing_wo_consumptions');
      if (nulls > 0) {
        throw new Error(
          `manufacturing_wo_consumptions backfill left ${nulls} row(s) with NULL tenant_id ` +
            '(parent work order missing). Resolve the orphans, then re-run migrations.',
        );
      }
      const after = await rowCount(db, 'manufacturing_wo_consumptions');
      if (after !== before) {
        throw new Error(`manufacturing_wo_consumptions row count changed during backfill: ${before} -> ${after}`);
      }
      await sql`ALTER TABLE manufacturing_wo_consumptions ALTER COLUMN tenant_id SET NOT NULL`.execute(db);
      await sql`
        CREATE INDEX IF NOT EXISTS idx_mfg_wo_consumptions_tenant_wo
        ON manufacturing_wo_consumptions (tenant_id, work_order_id)
      `.execute(db);
    }
  },

  async down(db: Kysely<unknown>): Promise<void> {
    if (await tableExists(db, 'manufacturing_bom_lines')) {
      await sql`DROP INDEX IF EXISTS idx_mfg_bom_lines_tenant_bom`.execute(db);
      await sql`ALTER TABLE manufacturing_bom_lines DROP COLUMN IF EXISTS tenant_id`.execute(db);
    }
    if (await tableExists(db, 'manufacturing_wo_consumptions')) {
      await sql`DROP INDEX IF EXISTS idx_mfg_wo_consumptions_tenant_wo`.execute(db);
      await sql`ALTER TABLE manufacturing_wo_consumptions DROP COLUMN IF EXISTS account_id`.execute(db);
      await sql`ALTER TABLE manufacturing_wo_consumptions DROP COLUMN IF EXISTS tenant_id`.execute(db);
    }
  },
};

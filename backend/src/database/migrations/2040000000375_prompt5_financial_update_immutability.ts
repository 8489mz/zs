import { sql, type Kysely } from 'kysely';

/**
 * 0375 — Prompt 5: UPDATE immutability for financial history.
 *
 * INV-PROMPT5-FINANCIAL-UPDATE-IMMUTABILITY: the 0371 trigger
 * already refuses DELETE on the history tables; this closes the
 * UPDATE door at the storage layer. Census of legitimate UPDATEs
 * (2026-12-22): journal_entries is only ever renumbered
 * (entry_no temp/official rename inside the posting transaction)
 * and stamped with reversal links (reversed_by_entry_id /
 * reversal_of_entry_id set once from NULL); journal_entry_lines
 * only carries bank-reconciliation stamps (is_reconciled /
 * reconciled_at); stock_movements, treasury_transactions,
 * customer_ledger and supplier_ledger have no UPDATE writer at
 * all. The trigger therefore allows exactly those metadata
 * transitions on posted rows and refuses every other change —
 * amounts, accounts, dates, status and ownership of a posted
 * journal can no longer be rewritten by any code path or stray
 * SQL. Draft (unposted) journal headers stay editable.
 *
 * The only bypass is the same transaction-local set_config the
 * wipe paths already use (app.allow_demo_wipe /
 * app.allow_tenant_purge / app.allow_tenant_reset_delete, set
 * inside the wipe transaction at its single choke point, plus
 * app.allow_financial_maintenance for an approved maintenance
 * transaction). Ordinary paths never set them; the lock returns
 * the moment the transaction ends. Forward-only.
 */

const HISTORY_TABLES = [
  'journal_entries',
  'journal_entry_lines',
  'stock_movements',
  'treasury_transactions',
  'customer_ledger',
  'supplier_ledger',
] as const;

async function tableExists(db: Kysely<any>, table: string): Promise<boolean> {
  const result = await sql<{ reg: string | null }>`SELECT to_regclass(${table})::text AS reg`.execute(db);
  return Boolean(result.rows[0]?.reg);
}

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE OR REPLACE FUNCTION zs_block_history_update() RETURNS trigger AS $$
    DECLARE
      old_json jsonb := to_jsonb(OLD);
      new_json jsonb := to_jsonb(NEW);
      allowed text[];
      key text;
    BEGIN
      IF current_setting('app.allow_demo_wipe', true) = 'on'
        OR current_setting('app.allow_tenant_purge', true) = 'on'
        OR current_setting('app.allow_tenant_reset_delete', true) = 'on'
        OR current_setting('app.allow_financial_maintenance', true) = 'on' THEN
        RETURN NEW;
      END IF;

      IF TG_TABLE_NAME = 'journal_entries' THEN
        -- Unposted headers are still being built; only a posted
        -- journal is financial history.
        IF OLD.status IS DISTINCT FROM 'posted' THEN
          RETURN NEW;
        END IF;
        allowed := ARRAY['entry_no', 'updated_at'];
        -- Reversal links may be stamped exactly once, from NULL.
        IF OLD.reversed_by_entry_id IS NULL THEN
          allowed := array_append(allowed, 'reversed_by_entry_id');
        END IF;
        IF OLD.reversal_of_entry_id IS NULL THEN
          allowed := array_append(allowed, 'reversal_of_entry_id');
        END IF;
      ELSIF TG_TABLE_NAME = 'journal_entry_lines' THEN
        allowed := ARRAY['is_reconciled', 'reconciled_at', 'updated_at'];
      ELSE
        allowed := ARRAY['updated_at'];
      END IF;

      FOR key IN SELECT jsonb_object_keys(old_json) LOOP
        IF key = ANY (allowed) THEN
          CONTINUE;
        END IF;
        IF (old_json -> key) IS DISTINCT FROM (new_json -> key) THEN
          RAISE EXCEPTION 'history table % is immutable: UPDATE of % refused (INV-PROMPT5-FINANCIAL-UPDATE-IMMUTABILITY)', TG_TABLE_NAME, key
            USING ERRCODE = '23001';
        END IF;
      END LOOP;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `.execute(db);

  for (const table of HISTORY_TABLES) {
    if (!(await tableExists(db, table))) continue;
    await sql.raw(`DROP TRIGGER IF EXISTS trg_zs_history_update_immutable ON "${table}"`).execute(db);
    await sql
      .raw(
        `CREATE TRIGGER trg_zs_history_update_immutable BEFORE UPDATE ON "${table}" FOR EACH ROW EXECUTE FUNCTION zs_block_history_update()`,
      )
      .execute(db);
  }
}

export async function down(_db: Kysely<any>): Promise<void> {
  // Forward-only: dropping the trigger would re-open silent
  // rewriting of posted financial history.
}
export const migration = { up, down };

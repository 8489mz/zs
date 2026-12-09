import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000355: unique partial index on sales (tenant_id, doc_no).
 *
 * Closes the final legacy exclusion left by migration 0344
 * (INV-LEGACY-DOC-NUMBER-UNIQUE-BACKSTOP): commercial-subscription.service.ts
 * previously generated SUB-INV-YYMMDD-<invoices_count+1> from a per-subscription
 * counter, causing deterministic same-day collisions across subscriptions.
 * Now that subscription invoicing allocates a tenant+day advisory-locked
 * sequence inside the transaction, PostgreSQL enforces uniqueness on
 * sales (tenant_id, doc_no) WHERE doc_no IS NOT NULL via uq_sales_tenant_doc_no.
 *
 * STRICT FAIL-LOUD PRODUCTION SAFETY:
 * Pre-checks sales for any pre-existing duplicate (tenant_id, doc_no) groups
 * where doc_no IS NOT NULL. If any duplicates exist, migration aborts loudly
 * with the count and sample pairs — NEVER silently renumbering customer invoices.
 */

const INDEX_NAME = 'uq_sales_tenant_doc_no';

export async function up(db: Kysely<any>): Promise<void> {
  const dupes = await sql<{ tenant_id: string; doc_no: string; dup_count: number }>`
    SELECT tenant_id, doc_no, COUNT(*)::int AS dup_count
    FROM sales
    WHERE doc_no IS NOT NULL
    GROUP BY tenant_id, doc_no
    HAVING COUNT(*) > 1
    ORDER BY dup_count DESC, tenant_id ASC, doc_no ASC
  `.execute(db);

  if (dupes.rows.length > 0) {
    const sample = dupes.rows
      .slice(0, 10)
      .map((r) => `(${r.tenant_id}, ${r.doc_no} x${r.dup_count})`)
      .join(', ');
    throw new Error(
      `sales document-number unique backstop refused: sales already holds ${dupes.rows.length} duplicate (tenant_id, doc_no) group(s) [${sample}]; resolve duplicates first, never silently renumber rows`,
    );
  }

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS ${sql.ref(INDEX_NAME)}
    ON sales (tenant_id, doc_no)
    WHERE doc_no IS NOT NULL
  `.execute(db);

  const found = await sql<{ n: string }>`
    SELECT COUNT(*) AS n
    FROM pg_indexes
    WHERE indexname = ${INDEX_NAME}
  `.execute(db);
  if (Number(found.rows[0]?.n ?? 0) !== 1) {
    throw new Error(`sales document-number unique backstop incomplete: ${INDEX_NAME} does not exist after creation`);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS ${sql.ref(INDEX_NAME)}`.execute(db);
}

export const migration = { up, down };

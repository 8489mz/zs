import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000363: van Package 3 slice E database guards
 * (P1-24 units / P1-25 quarantine, plus the batch/bin/journal
 * backstops the audit asked for). Idempotent, PGlite-safe,
 * up/down, 0361/0362 pattern: every guard is probed before it is
 * added, pre-checks FAIL LOUDLY naming the violating rows instead
 * of letting a bare constraint error abort the deploy, and tables
 * a partial database does not have yet are skipped (the real chain
 * creates all of them long before 0363).
 *
 * (a) Batch quantity can never go negative. inventory_batches
 *     (0335) and pharmacy_batches (0008) both store quantity
 *     NUMERIC(14,3) with no CHECK, so a double deduct could drive
 *     a batch below zero and FEFO would keep allocating from a
 *     phantom-negative lot. CHECK (quantity >= 0) on both, after a
 *     pre-check that names every violating row
 *     (id, tenant, product, qty).
 *
 * (b) goods_receipt_lines.quarantine_released_qty — the cumulative
 *     quantity QA has released out of quarantine for the line.
 *     Before this column the release path capped each inspection
 *     at the line's accepted_qty with no memory of prior releases,
 *     so a second passed inspection released the same quantity
 *     again (stealing stock that was no longer quarantined, or
 *     failing deep inside the stock ledger). The column is
 *     NUMERIC(15,4) like accepted_qty, default 0, CHECK >= 0 and
 *     CHECK <= accepted_qty (accepted_qty exists since 0106).
 *
 *     BACKFILL, and its documented ambiguity: there is no released
 *     flag or released-qty record anywhere in the schema — the
 *     only historical evidence is quality_inspections
 *     (reference_doc_type='goods_receipt', status <> 'failed',
 *     accepted_qty). The reference resolves exactly like the
 *     release path resolves it: a numeric reference naming a
 *     quarantined line id of that product wins, otherwise the
 *     reference is a goods_receipt_notes doc_no and the accepted
 *     sum is allocated across that receipt's quarantined lines for
 *     the product in line-id order. Each line's backfill is capped
 *     at its accepted_qty. Allocation across several same-product
 *     lines of one receipt is therefore reconstructed, not
 *     recorded — it can attribute a release to an earlier line
 *     than the one physically picked, but the per-receipt total
 *     and the cap are exact, which is what stops a repeat release
 *     from stealing. An inspection recorded before the quarantine
 *     release feature existed (it moved no stock then) still
 *     counts: the backfill errs toward "already released", the
 *     fail-safe direction for stock. Re-running up() never lowers
 *     the column (GREATEST of stored vs recomputed), so releases
 *     recorded after this migration are never rewound.
 *
 * (c) Journal dedup for the two van transfer sources. The van
 *     unique index idx_journal_entries_van_sales_uniq (0151, widened
 *     by 0156 and 0315) covers (tenant_id, source_type, source_id)
 *     for van_trip_settlement / van_field_collection /
 *     van_field_return / van_damaged_swap. Package 3 posts
 *     'van_reload_transfer' and 'van_inter_van_transfer' journals;
 *     without the index a concurrent retry double-posts the
 *     transfer value. The index is dropped and recreated with the
 *     two types added (0315 pattern), after a duplicate pre-check
 *     over the full type list naming any duplicate group. Same
 *     semantics as the existing types: no reversed-entry filter,
 *     one journal per (tenant, type, source) ever.
 *
 * (d) Bin allocations: one row per (tenant_id, bin_id, product_id)
 *     and quantity >= 0. product_bin_allocations (0064) has only
 *     non-unique lookup indexes, so two concurrent upserts could
 *     split one bin/product balance across rows and every reader
 *     summing or picking one row would disagree. Pre-checks name
 *     duplicate groups and negative rows and fail loudly; nothing
 *     is merged or zeroed silently.
 *
 * down() drops only what this migration added and restores the
 * journal index to its 0315 type list.
 */

const BATCH_TABLES = ['inventory_batches', 'pharmacy_batches'] as const;

const JOURNAL_INDEX = 'idx_journal_entries_van_sales_uniq';
const JOURNAL_TYPES_BEFORE = ['van_trip_settlement', 'van_field_collection', 'van_field_return', 'van_damaged_swap'];
const JOURNAL_TYPES_AFTER = [...JOURNAL_TYPES_BEFORE, 'van_reload_transfer', 'van_inter_van_transfer'];

const BIN_UNIQUE_INDEX = 'uq_product_bin_allocations_tenant_bin_product';
const BIN_QTY_CHECK = 'chk_product_bin_allocations_quantity_nonnegative';
const RELEASED_NONNEG_CHECK = 'chk_grn_lines_quarantine_released_nonnegative';
const RELEASED_CAP_CHECK = 'chk_grn_lines_quarantine_released_within_accepted';

async function tableExists(db: Kysely<any>, table: string): Promise<boolean> {
  const found = await sql<{ exists: boolean }>`
    SELECT (to_regclass(${`public.${table}`}) IS NOT NULL) AS exists
  `.execute(db);
  return found.rows[0]?.exists === true;
}

async function constraintExists(db: Kysely<any>, table: string, constraint: string): Promise<boolean> {
  const found = await sql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = ${constraint} AND conrelid = to_regclass(${`public.${table}`})
    ) AS exists
  `.execute(db);
  return found.rows[0]?.exists === true;
}

async function addCheckIfMissing(db: Kysely<any>, table: string, constraint: string, checkSql: string): Promise<void> {
  if (await constraintExists(db, table, constraint)) return;
  await sql`
    ALTER TABLE ${sql.table(table)}
    ADD CONSTRAINT ${sql.ref(constraint)} CHECK (${sql.raw(checkSql)})
  `.execute(db);
}

/** (a) quantity >= 0 on both batch ledgers, naming violators. */
async function guardBatchQuantities(db: Kysely<any>): Promise<void> {
  for (const table of BATCH_TABLES) {
    if (!(await tableExists(db, table))) continue;
    const constraint = `chk_${table}_quantity_nonnegative`;
    if (await constraintExists(db, table, constraint)) continue;
    const violators = await sql<{ id: string; tenant_id: string; product_id: string | null; quantity: string }>`
      SELECT id::text AS id, tenant_id, product_id::text AS product_id, quantity::text AS quantity
      FROM ${sql.table(table)}
      WHERE quantity < 0
      ORDER BY id
      LIMIT 21
    `.execute(db);
    if (violators.rows.length > 0) {
      const named = violators.rows
        .slice(0, 20)
        .map((r) => `id=${r.id} tenant=${r.tenant_id} product=${r.product_id ?? 'null'} qty=${r.quantity}`)
        .join('; ');
      throw new Error(
        `batch quantity guard refused: ${table} already holds negative-quantity row(s) (${named}${violators.rows.length > 20 ? '; …' : ''}); resolve the negative batches first, never silently zero batch stock`,
      );
    }
    await addCheckIfMissing(db, table, constraint, 'quantity >= 0');
  }
}

/**
 * (b) backfill quarantine_released_qty from passed/conditional
 * goods-receipt inspections (see header for the ambiguity note).
 * Allocation mirrors the release path: line-id reference first,
 * else doc_no with lines in id order, capped per line at
 * accepted_qty, never lowering a stored value.
 */
async function backfillQuarantineReleased(db: Kysely<any>): Promise<void> {
  if (!(await tableExists(db, 'quality_inspections'))) return;
  if (!(await tableExists(db, 'goods_receipt_notes'))) return;

  const lines = await sql<{
    id: string;
    tenant_id: string;
    grn_id: string;
    doc_no: string;
    product_id: string;
    accepted_qty: string;
    quarantine_released_qty: string;
  }>`
    SELECT l.id::text AS id, l.tenant_id, l.grn_id::text AS grn_id, g.doc_no,
           l.product_id::text AS product_id, l.accepted_qty::text AS accepted_qty,
           l.quarantine_released_qty::text AS quarantine_released_qty
    FROM goods_receipt_lines l
    JOIN goods_receipt_notes g ON g.id = l.grn_id AND g.tenant_id = l.tenant_id
    WHERE l.quarantine_location_id IS NOT NULL AND l.accepted_qty > 0
    ORDER BY l.id
  `.execute(db);
  if (lines.rows.length === 0) return;

  const inspections = await sql<{
    tenant_id: string;
    reference_doc_id: string;
    product_id: string;
    accepted_qty: string;
  }>`
    SELECT tenant_id, reference_doc_id, product_id::text AS product_id,
           accepted_qty::text AS accepted_qty
    FROM quality_inspections
    WHERE reference_doc_type = 'goods_receipt'
      AND status <> 'failed'
      AND accepted_qty > 0
    ORDER BY created_at, id
  `.execute(db);
  if (inspections.rows.length === 0) return;

  type LineState = {
    id: string;
    tenantId: string;
    docNo: string;
    productId: string;
    cap: number;
    stored: number;
    allocated: number;
  };
  const states: LineState[] = lines.rows.map((r) => ({
    id: r.id,
    tenantId: r.tenant_id,
    docNo: r.doc_no,
    productId: r.product_id,
    cap: Number(r.accepted_qty),
    stored: Number(r.quarantine_released_qty),
    allocated: 0,
  }));
  const byId = new Map(states.map((s) => [`${s.tenantId}:${s.id}`, s]));
  const byDoc = new Map<string, LineState[]>();
  for (const state of states) {
    const key = `${state.tenantId}:${state.docNo}:${state.productId}`;
    if (!byDoc.has(key)) byDoc.set(key, []);
    byDoc.get(key)!.push(state);
  }

  for (const inspection of inspections.rows) {
    let remaining = Number(inspection.accepted_qty);
    const reference = String(inspection.reference_doc_id || '').trim();
    if (!reference || !(remaining > 0)) continue;
    let targets: LineState[] = [];
    if (/^\d+$/.test(reference)) {
      const byLine = byId.get(`${inspection.tenant_id}:${reference}`);
      if (byLine && byLine.productId === String(inspection.product_id)) targets = [byLine];
    }
    if (targets.length === 0) {
      targets = byDoc.get(`${inspection.tenant_id}:${reference}:${inspection.product_id}`) || [];
    }
    for (const target of targets) {
      if (remaining <= 0) break;
      const room = Math.max(0, target.cap - target.allocated);
      const take = Math.min(room, remaining);
      target.allocated = Number((target.allocated + take).toFixed(4));
      remaining = Number((remaining - take).toFixed(4));
    }
  }

  for (const state of states) {
    const backfilled = Math.min(state.cap, Math.max(state.stored, state.allocated));
    if (backfilled !== state.stored) {
      await sql`
        UPDATE goods_receipt_lines
        SET quarantine_released_qty = ${backfilled}
        WHERE id = ${Number(state.id)} AND tenant_id = ${state.tenantId}
      `.execute(db);
    }
  }
}

async function guardQuarantineReleased(db: Kysely<any>): Promise<void> {
  if (!(await tableExists(db, 'goods_receipt_lines'))) return;
  await sql`
    ALTER TABLE goods_receipt_lines
    ADD COLUMN IF NOT EXISTS quarantine_released_qty NUMERIC(15, 4) NOT NULL DEFAULT 0
  `.execute(db);

  await backfillQuarantineReleased(db);

  // Pre-check before the CHECKs: a stored value outside
  // [0, accepted_qty] (only possible from a partial/manual write)
  // is named, never clamped silently.
  const violators = await sql<{
    id: string;
    tenant_id: string;
    product_id: string;
    accepted_qty: string;
    quarantine_released_qty: string;
  }>`
    SELECT id::text AS id, tenant_id, product_id::text AS product_id,
           accepted_qty::text AS accepted_qty,
           quarantine_released_qty::text AS quarantine_released_qty
    FROM goods_receipt_lines
    WHERE quarantine_released_qty < 0 OR quarantine_released_qty > accepted_qty
    ORDER BY id
    LIMIT 21
  `.execute(db);
  if (violators.rows.length > 0) {
    const named = violators.rows
      .slice(0, 20)
      .map(
        (r) =>
          `id=${r.id} tenant=${r.tenant_id} product=${r.product_id} accepted=${r.accepted_qty} released=${r.quarantine_released_qty}`,
      )
      .join('; ');
    throw new Error(
      `quarantine released-qty guard refused: goods_receipt_lines already holds out-of-range quarantine_released_qty row(s) (${named}${violators.rows.length > 20 ? '; …' : ''}); resolve them first, never silently clamp released quantities`,
    );
  }

  await addCheckIfMissing(db, 'goods_receipt_lines', RELEASED_NONNEG_CHECK, 'quarantine_released_qty >= 0');
  await addCheckIfMissing(db, 'goods_receipt_lines', RELEASED_CAP_CHECK, 'quarantine_released_qty <= accepted_qty');
}

/** (c) extend the van journal unique index to the transfer sources. */
async function guardJournalDedup(db: Kysely<any>): Promise<void> {
  if (!(await tableExists(db, 'journal_entries'))) return;
  const dupes = await sql<{ tenant_id: string; source_type: string; source_id: string; n: string }>`
    SELECT tenant_id, source_type, source_id::text AS source_id, COUNT(*)::text AS n
    FROM journal_entries
    WHERE source_id IS NOT NULL
      AND source_type IN (${sql.join(JOURNAL_TYPES_AFTER)})
    GROUP BY tenant_id, source_type, source_id
    HAVING COUNT(*) > 1
    ORDER BY tenant_id, source_type, source_id
    LIMIT 21
  `.execute(db);
  if (dupes.rows.length > 0) {
    const named = dupes.rows
      .slice(0, 20)
      .map((r) => `tenant=${r.tenant_id} source=${r.source_type}#${r.source_id} x${r.n}`)
      .join('; ');
    throw new Error(
      `van journal dedup guard refused: journal_entries already holds duplicate source journal(s) (${named}${dupes.rows.length > 20 ? '; …' : ''}); resolve the duplicates first, never silently merge posted journals`,
    );
  }
  const typeLiterals = sql.join(JOURNAL_TYPES_AFTER.map((t) => sql.lit(t)));
  await sql`DROP INDEX IF EXISTS ${sql.ref(JOURNAL_INDEX)}`.execute(db);
  await sql`
    CREATE UNIQUE INDEX ${sql.ref(JOURNAL_INDEX)}
    ON journal_entries (tenant_id, source_type, source_id)
    WHERE source_type IN (${typeLiterals})
  `.execute(db);
}

/** (d) bin allocation uniqueness + non-negative quantity. */
async function guardBinAllocations(db: Kysely<any>): Promise<void> {
  if (!(await tableExists(db, 'product_bin_allocations'))) return;

  const negatives = await sql<{
    id: string;
    tenant_id: string;
    bin_id: string;
    product_id: string;
    quantity: string;
  }>`
    SELECT id::text AS id, tenant_id, bin_id::text AS bin_id,
           product_id::text AS product_id, quantity::text AS quantity
    FROM product_bin_allocations
    WHERE quantity < 0
    ORDER BY id
    LIMIT 21
  `.execute(db);
  if (negatives.rows.length > 0) {
    const named = negatives.rows
      .slice(0, 20)
      .map((r) => `id=${r.id} tenant=${r.tenant_id} bin=${r.bin_id} product=${r.product_id} qty=${r.quantity}`)
      .join('; ');
    throw new Error(
      `bin allocation guard refused: product_bin_allocations already holds negative-quantity row(s) (${named}${negatives.rows.length > 20 ? '; …' : ''}); resolve them first, never silently zero bin stock`,
    );
  }

  const dupes = await sql<{ tenant_id: string; bin_id: string; product_id: string; n: string; ids: string }>`
    SELECT tenant_id, bin_id::text AS bin_id, product_id::text AS product_id,
           COUNT(*)::text AS n, string_agg(id::text, ',' ORDER BY id) AS ids
    FROM product_bin_allocations
    GROUP BY tenant_id, bin_id, product_id
    HAVING COUNT(*) > 1
    ORDER BY tenant_id, bin_id, product_id
    LIMIT 21
  `.execute(db);
  if (dupes.rows.length > 0) {
    const named = dupes.rows
      .slice(0, 20)
      .map((r) => `tenant=${r.tenant_id} bin=${r.bin_id} product=${r.product_id} rows=${r.ids} x${r.n}`)
      .join('; ');
    throw new Error(
      `bin allocation guard refused: product_bin_allocations already holds duplicate (tenant, bin, product) row(s) (${named}${dupes.rows.length > 20 ? '; …' : ''}); merge the split bin balances first, never silently drop one`,
    );
  }

  await addCheckIfMissing(db, 'product_bin_allocations', BIN_QTY_CHECK, 'quantity >= 0');
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS ${sql.ref(BIN_UNIQUE_INDEX)}
    ON product_bin_allocations (tenant_id, bin_id, product_id)
  `.execute(db);
}

export async function up(db: Kysely<any>): Promise<void> {
  await guardBatchQuantities(db);
  await guardQuarantineReleased(db);
  await guardJournalDedup(db);
  await guardBinAllocations(db);

  // Post-check: every guard this migration owns exists on the
  // tables that are present.
  const expected: Array<{ table: string; constraint: string }> = [
    ...BATCH_TABLES.map((table) => ({ table, constraint: `chk_${table}_quantity_nonnegative` })),
    { table: 'goods_receipt_lines', constraint: RELEASED_NONNEG_CHECK },
    { table: 'goods_receipt_lines', constraint: RELEASED_CAP_CHECK },
    { table: 'product_bin_allocations', constraint: BIN_QTY_CHECK },
  ];
  for (const { table, constraint } of expected) {
    if (!(await tableExists(db, table))) continue;
    if (!(await constraintExists(db, table, constraint))) {
      throw new Error(
        `van pack3 guards migration incomplete: constraint ${constraint} on ${table} does not exist after creation`,
      );
    }
  }
  for (const [table, index] of [
    ['journal_entries', JOURNAL_INDEX],
    ['product_bin_allocations', BIN_UNIQUE_INDEX],
  ] as const) {
    if (!(await tableExists(db, table))) continue;
    const found = await sql<{ n: string }>`
      SELECT COUNT(*)::text AS n FROM pg_indexes WHERE indexname = ${index}
    `.execute(db);
    if (Number(found.rows[0]?.n ?? 0) !== 1) {
      throw new Error(`van pack3 guards migration incomplete: index ${index} does not exist after creation`);
    }
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS ${sql.ref(BIN_UNIQUE_INDEX)}`.execute(db);
  if (await tableExists(db, 'product_bin_allocations')) {
    await sql`
      ALTER TABLE product_bin_allocations DROP CONSTRAINT IF EXISTS ${sql.ref(BIN_QTY_CHECK)}
    `.execute(db);
  }

  // Restore the journal index to its 0315 type list.
  if (await tableExists(db, 'journal_entries')) {
    const typeLiterals = sql.join(JOURNAL_TYPES_BEFORE.map((t) => sql.lit(t)));
    await sql`DROP INDEX IF EXISTS ${sql.ref(JOURNAL_INDEX)}`.execute(db);
    await sql`
      CREATE UNIQUE INDEX ${sql.ref(JOURNAL_INDEX)}
      ON journal_entries (tenant_id, source_type, source_id)
      WHERE source_type IN (${typeLiterals})
    `.execute(db);
  }

  if (await tableExists(db, 'goods_receipt_lines')) {
    await sql`
      ALTER TABLE goods_receipt_lines DROP CONSTRAINT IF EXISTS ${sql.ref(RELEASED_CAP_CHECK)}
    `.execute(db);
    await sql`
      ALTER TABLE goods_receipt_lines DROP CONSTRAINT IF EXISTS ${sql.ref(RELEASED_NONNEG_CHECK)}
    `.execute(db);
    await sql`ALTER TABLE goods_receipt_lines DROP COLUMN IF EXISTS quarantine_released_qty`.execute(db);
  }

  for (const table of BATCH_TABLES) {
    if (!(await tableExists(db, table))) continue;
    await sql`
      ALTER TABLE ${sql.table(table)}
      DROP CONSTRAINT IF EXISTS ${sql.ref(`chk_${table}_quantity_nonnegative`)}
    `.execute(db);
  }
}

export const migration = { up, down };

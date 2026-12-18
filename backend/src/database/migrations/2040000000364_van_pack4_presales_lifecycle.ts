import { sql, type Kysely } from 'kysely';

/*
 * Migration 2040000000364: van Package 4 slice A pre-sales lifecycle
 * columns. Idempotent, PGlite-safe, up/down, 0361-0363 pattern:
 * every object is probed before it is added, pre-checks FAIL LOUDLY
 * naming the violating rows instead of letting a bare constraint
 * error abort the deploy, and tables a partial database does not
 * have yet are skipped (the real chain creates all of them long
 * before 0364).
 *
 * Columns:
 * - sales_orders.load_requisition_id: the van load permit an
 *   approved pre-sales order was allocated to (allocated_for_load),
 *   FK to van_load_requisitions ON DELETE SET NULL.
 * - sales_orders.assigned_rep_id: the rep whose van delivers the
 *   order (may differ from the booking rep_id), FK to
 *   delivery_representatives ON DELETE SET NULL.
 * - sales_orders.delivered_at: when the door outcome was recorded.
 * - sales_orders.actual_payment_method: the tender actually taken
 *   at the door (cash/card/instapay/wallet/credit), CHECK-bound.
 * - sales_order_items.rejected_quantity: door-rejected quantity in
 *   the line's sold unit, NUMERIC(15,4) default 0, CHECK >= 0. The
 *   remainder stays in van stock; this column is its record.
 * - delivery_representatives.branch_id: the rep's home branch,
 *   nullable FK to branches ON DELETE SET NULL + index, so rep
 *   scope can resolve branch warehouses without load-history
 *   evidence alone.
 *
 * Backfill (idempotent, nulls only, pre-sales orders only):
 * - assigned_rep_id := rep_id where the booking rep still exists
 *   (historical orders were delivered by their booking rep; the
 *   column did not exist to say otherwise).
 * - delivered_at / actual_payment_method for legacy 'converted'
 *   orders: from the linked sale's created_at and the order's
 *   payment_terms, where those rows/values exist. Historical
 *   'converted' and 'pending_supervisor' statuses are NOT rewritten:
 *   reads keep treating them as terminal / pending respectively.
 * Re-running up() never overwrites a value already recorded.
 *
 * down() drops only what this migration added.
 */

const PAYMENT_METHODS = ['cash', 'card', 'instapay', 'wallet', 'credit'];
const PAYMENT_CHECK = 'chk_sales_orders_actual_payment_method';
const REJECTED_CHECK = 'chk_sales_order_items_rejected_quantity_nonnegative';

const FK_DEFS: Array<{ table: string; column: string; constraint: string; target: string }> = [
  {
    table: 'sales_orders',
    column: 'load_requisition_id',
    constraint: 'fk_sales_orders_load_requisition',
    target: 'van_load_requisitions',
  },
  {
    table: 'sales_orders',
    column: 'assigned_rep_id',
    constraint: 'fk_sales_orders_assigned_rep',
    target: 'delivery_representatives',
  },
  {
    table: 'delivery_representatives',
    column: 'branch_id',
    constraint: 'fk_delivery_representatives_branch',
    target: 'branches',
  },
];

const INDEX_DEFS: Array<{ name: string; table: string; columns: string }> = [
  { name: 'idx_sales_orders_load_requisition', table: 'sales_orders', columns: 'load_requisition_id' },
  {
    name: 'idx_sales_orders_assigned_rep_status',
    table: 'sales_orders',
    columns: 'tenant_id, assigned_rep_id, status',
  },
  { name: 'idx_delivery_representatives_branch', table: 'delivery_representatives', columns: 'branch_id' },
];

async function tableExists(db: Kysely<any>, table: string): Promise<boolean> {
  const found = await sql<{ exists: boolean }>`
    SELECT (to_regclass(${`public.${table}`}) IS NOT NULL) AS exists
  `.execute(db);
  return found.rows[0]?.exists === true;
}

async function columnExists(db: Kysely<any>, table: string, column: string): Promise<boolean> {
  const found = await sql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ${table} AND column_name = ${column}
    ) AS exists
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

async function addColumnIfMissing(db: Kysely<any>, table: string, column: string, definition: string): Promise<void> {
  if (!(await tableExists(db, table))) return;
  if (await columnExists(db, table, column)) return;
  await sql`ALTER TABLE ${sql.table(table)} ADD COLUMN ${sql.ref(column)} ${sql.raw(definition)}`.execute(db);
}

/** Orphan pre-check for one FK column, naming the violating rows. */
async function assertNoOrphans(db: Kysely<any>, table: string, column: string, target: string): Promise<void> {
  if (!(await tableExists(db, table)) || !(await tableExists(db, target))) return;
  if (!(await columnExists(db, table, column))) return;
  const orphans = await sql<{ id: string; tenant_id: string; ref: string }>`
    SELECT t.id::text AS id, t.tenant_id::text AS tenant_id, t.${sql.ref(column)}::text AS ref
    FROM ${sql.table(table)} t
    LEFT JOIN ${sql.table(target)} r ON r.id = t.${sql.ref(column)}
    WHERE t.${sql.ref(column)} IS NOT NULL AND r.id IS NULL
    ORDER BY t.id
    LIMIT 50
  `.execute(db);
  if (orphans.rows.length > 0) {
    const named = orphans.rows.map((r) => `#${r.id} (tenant ${r.tenant_id}, ${column}=${r.ref})`).join(', ');
    throw new Error(
      `Migration 0364 pre-check failed: ${table}.${column} points at missing ${target} rows: ${named}. ` +
        'Fix or null those references, then re-run the migration.',
    );
  }
}

export async function up(db: Kysely<any>): Promise<void> {
  // Columns first (a partial database may lack the tables entirely).
  await addColumnIfMissing(db, 'sales_orders', 'load_requisition_id', 'BIGINT');
  await addColumnIfMissing(db, 'sales_orders', 'assigned_rep_id', 'BIGINT');
  await addColumnIfMissing(db, 'sales_orders', 'delivered_at', 'TIMESTAMPTZ');
  await addColumnIfMissing(db, 'sales_orders', 'actual_payment_method', 'VARCHAR(32)');
  await addColumnIfMissing(db, 'sales_order_items', 'rejected_quantity', 'NUMERIC(15,4) NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'delivery_representatives', 'branch_id', 'BIGINT');

  // Pre-checks fail loudly naming rows, before any constraint lands.
  for (const fk of FK_DEFS) {
    await assertNoOrphans(db, fk.table, fk.column, fk.target);
  }
  if (
    (await tableExists(db, 'sales_order_items')) &&
    (await columnExists(db, 'sales_order_items', 'rejected_quantity'))
  ) {
    const negatives = await sql<{ id: string; tenant_id: string; qty: string }>`
      SELECT id::text AS id, tenant_id::text AS tenant_id, rejected_quantity::text AS qty
      FROM sales_order_items WHERE rejected_quantity < 0 ORDER BY id LIMIT 50
    `.execute(db);
    if (negatives.rows.length > 0) {
      const named = negatives.rows
        .map((r) => `#${r.id} (tenant ${r.tenant_id}, rejected_quantity=${r.qty})`)
        .join(', ');
      throw new Error(
        `Migration 0364 pre-check failed: sales_order_items.rejected_quantity is negative on rows: ${named}. ` +
          'Correct those quantities, then re-run the migration.',
      );
    }
  }
  if ((await tableExists(db, 'sales_orders')) && (await columnExists(db, 'sales_orders', 'actual_payment_method'))) {
    const literals = sql.join(PAYMENT_METHODS.map((m) => sql.lit(m)));
    const invalid = await sql<{ id: string; tenant_id: string; method: string }>`
      SELECT id::text AS id, tenant_id::text AS tenant_id, actual_payment_method AS method
      FROM sales_orders
      WHERE actual_payment_method IS NOT NULL AND actual_payment_method NOT IN (${literals})
      ORDER BY id LIMIT 50
    `.execute(db);
    if (invalid.rows.length > 0) {
      const named = invalid.rows.map((r) => `#${r.id} (tenant ${r.tenant_id}, method=${r.method})`).join(', ');
      throw new Error(
        `Migration 0364 pre-check failed: sales_orders.actual_payment_method holds unknown methods on rows: ${named}. ` +
          'Correct those values, then re-run the migration.',
      );
    }
  }

  // Backfill, nulls only. assigned_rep_id from the booking rep where
  // that rep still exists (the FK below would refuse a dangling id).
  if (
    (await tableExists(db, 'sales_orders')) &&
    (await columnExists(db, 'sales_orders', 'assigned_rep_id')) &&
    (await columnExists(db, 'sales_orders', 'rep_id')) &&
    (await tableExists(db, 'delivery_representatives'))
  ) {
    await sql`
      UPDATE sales_orders so
      SET assigned_rep_id = so.rep_id
      WHERE so.assigned_rep_id IS NULL
        AND so.rep_id IS NOT NULL
        AND so.order_source = 'pre_sales_rep'
        AND EXISTS (SELECT 1 FROM delivery_representatives dr WHERE dr.id = so.rep_id)
    `.execute(db);
  }
  if (
    (await tableExists(db, 'sales_orders')) &&
    (await columnExists(db, 'sales_orders', 'actual_payment_method')) &&
    (await columnExists(db, 'sales_orders', 'payment_terms'))
  ) {
    const literals = sql.join(PAYMENT_METHODS.map((m) => sql.lit(m)));
    await sql`
      UPDATE sales_orders
      SET actual_payment_method = payment_terms
      WHERE actual_payment_method IS NULL
        AND status = 'converted'
        AND order_source = 'pre_sales_rep'
        AND payment_terms IN (${literals})
    `.execute(db);
  }
  if (
    (await tableExists(db, 'sales_orders')) &&
    (await columnExists(db, 'sales_orders', 'delivered_at')) &&
    (await columnExists(db, 'sales_orders', 'sale_id')) &&
    (await tableExists(db, 'sales'))
  ) {
    await sql`
      UPDATE sales_orders so
      SET delivered_at = s.created_at
      FROM sales s
      WHERE so.delivered_at IS NULL
        AND so.status = 'converted'
        AND so.order_source = 'pre_sales_rep'
        AND so.sale_id = s.id
    `.execute(db);
  }

  // Foreign keys, ON DELETE SET NULL: deleting a permit/rep/branch
  // unlinks the order, never deletes the order history.
  for (const fk of FK_DEFS) {
    if (!(await tableExists(db, fk.table)) || !(await tableExists(db, fk.target))) continue;
    if (!(await columnExists(db, fk.table, fk.column))) continue;
    if (await constraintExists(db, fk.table, fk.constraint)) continue;
    await sql`
      ALTER TABLE ${sql.table(fk.table)}
      ADD CONSTRAINT ${sql.ref(fk.constraint)}
      FOREIGN KEY (${sql.ref(fk.column)}) REFERENCES ${sql.table(fk.target)}(id) ON DELETE SET NULL
    `.execute(db);
  }

  // Checks.
  if (
    (await tableExists(db, 'sales_order_items')) &&
    (await columnExists(db, 'sales_order_items', 'rejected_quantity')) &&
    !(await constraintExists(db, 'sales_order_items', REJECTED_CHECK))
  ) {
    await sql`
      ALTER TABLE sales_order_items
      ADD CONSTRAINT ${sql.ref(REJECTED_CHECK)} CHECK (rejected_quantity >= 0)
    `.execute(db);
  }
  if (
    (await tableExists(db, 'sales_orders')) &&
    (await columnExists(db, 'sales_orders', 'actual_payment_method')) &&
    !(await constraintExists(db, 'sales_orders', PAYMENT_CHECK))
  ) {
    const literals = sql.join(PAYMENT_METHODS.map((m) => sql.lit(m)));
    await sql`
      ALTER TABLE sales_orders
      ADD CONSTRAINT ${sql.ref(PAYMENT_CHECK)}
      CHECK (actual_payment_method IS NULL OR actual_payment_method IN (${literals}))
    `.execute(db);
  }

  // Indexes.
  for (const idx of INDEX_DEFS) {
    if (!(await tableExists(db, idx.table))) continue;
    const firstColumn =
      idx.columns.split(',')[0].trim() === 'tenant_id' ? 'assigned_rep_id' : idx.columns.split(',')[0].trim();
    if (!(await columnExists(db, idx.table, firstColumn))) continue;
    await sql`
      CREATE INDEX IF NOT EXISTS ${sql.ref(idx.name)}
      ON ${sql.table(idx.table)} (${sql.raw(idx.columns)})
    `.execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const idx of INDEX_DEFS) {
    await sql`DROP INDEX IF EXISTS ${sql.ref(idx.name)}`.execute(db);
  }
  if (await tableExists(db, 'sales_orders')) {
    await sql`ALTER TABLE sales_orders DROP CONSTRAINT IF EXISTS ${sql.ref(PAYMENT_CHECK)}`.execute(db);
  }
  if (await tableExists(db, 'sales_order_items')) {
    await sql`ALTER TABLE sales_order_items DROP CONSTRAINT IF EXISTS ${sql.ref(REJECTED_CHECK)}`.execute(db);
  }
  for (const fk of FK_DEFS) {
    if (!(await tableExists(db, fk.table))) continue;
    await sql`
      ALTER TABLE ${sql.table(fk.table)} DROP CONSTRAINT IF EXISTS ${sql.ref(fk.constraint)}
    `.execute(db);
  }
  const columns: Array<[string, string]> = [
    ['sales_orders', 'load_requisition_id'],
    ['sales_orders', 'assigned_rep_id'],
    ['sales_orders', 'delivered_at'],
    ['sales_orders', 'actual_payment_method'],
    ['sales_order_items', 'rejected_quantity'],
    ['delivery_representatives', 'branch_id'],
  ];
  for (const [table, column] of columns) {
    if (!(await tableExists(db, table))) continue;
    await sql`ALTER TABLE ${sql.table(table)} DROP COLUMN IF EXISTS ${sql.ref(column)}`.execute(db);
  }
}

export const migration = { up, down };

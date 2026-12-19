import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'fs';
import * as path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import {
  deleteTenantBatchRows,
  insertBatchRow,
  insertBatchRowReturningAll,
  insertBatchRowReturningId,
  updateBatchRow,
  updateBatchRowReturningAll,
  updateBatchRowsByIds,
} from '../../src/common/utils/batch-ledger-writer';

/*
 * Core Pack 2 Axis 1 — central batch writer (inventory_batches +
 * pharmacy_batches).
 *
 * 1. Ratchet guard: no direct write to either batch ledger anywhere in
 *    backend/src outside the writer itself (literal table names, dynamic
 *    table variables assigned a batch-table literal, and raw SQL).
 *    EXCEPTIONS is pinned EXACT (found must equal pinned): a new direct
 *    write fails, and a stale exception also fails, so the list can only
 *    shrink. Self-tests prove the scanner catches each shape.
 * 2. Real behavior on PGlite: writer insert/update/delete on BOTH tables
 *    keeps sum(batches) == product_location_stock for the location, and
 *    fail-closed validation (bad table, empty tenant, negative quantity,
 *    identity mutation) writes nothing.
 */

const SRC_ROOT = path.resolve(__dirname, '../../src');
const WRITER_REL = 'common/utils/batch-ledger-writer.ts';

// Shrink-only exceptions, pinned exact as `file:op:table` counts.
// Empty since Axis 1 converted all 57 known sites; adding an entry here
// to silence a new direct write is forbidden — route it via the writer.
const EXCEPTIONS: Record<string, number> = {};

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** Scan one source text for direct batch-ledger writes. */
export function scanBatchWrites(relFile: string, source: string): Record<string, number> {
  const found: Record<string, number> = {};
  const bump = (op: string, table: string) => {
    const key = `${relFile}:${op}:${table}`;
    found[key] = (found[key] ?? 0) + 1;
  };
  // Literal Kysely writes.
  for (const m of source.matchAll(
    /\.(insertInto|updateTable|deleteFrom)\(\s*'(inventory_batches|pharmacy_batches)'\s*\)/g,
  )) {
    bump(m[1], m[2]);
  }
  // Raw SQL writes.
  for (const m of source.matchAll(
    /\b(insert\s+into|update|delete\s+from)\s+"?(inventory_batches|pharmacy_batches)"?\b/gi,
  )) {
    bump(`raw:${m[1].toLowerCase().replace(/\s+/g, ' ')}`, m[2].toLowerCase());
  }
  // Dynamic table variables: identifiers assigned a batch-table literal
  // (ternary or plain) anywhere in the file, then used as the write target.
  const dynamicVars = new Set<string>();
  for (const m of source.matchAll(
    /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=[^;]*?'(?:inventory_batches|pharmacy_batches)'/gs,
  )) {
    dynamicVars.add(m[1]);
  }
  for (const name of dynamicVars) {
    const re = new RegExp(`\\.(insertInto|updateTable|deleteFrom)\\(\\s*${name}\\s*\\)`, 'g');
    for (const m of source.matchAll(re)) bump(m[1], `dynamic:${name}`);
  }
  return found;
}

function guardScan(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const file of walk(SRC_ROOT)) {
    const rel = path.relative(SRC_ROOT, file).split(path.sep).join('/');
    if (rel === WRITER_REL) continue;
    if (rel.startsWith('database/migrations/')) continue;
    if (rel.endsWith('.spec.ts')) continue;
    Object.assign(found, scanBatchWrites(rel, fs.readFileSync(file, 'utf8')));
  }
  return found;
}

function assertGuard(): void {
  // Self-tests: the scanner must catch every direct-write shape.
  assert.deepEqual(
    scanBatchWrites('x.ts', `await trx.updateTable('inventory_batches').set({ quantity: 1 }).execute();`),
    { 'x.ts:updateTable:inventory_batches': 1 },
    'scanner must catch literal updateTable',
  );
  assert.deepEqual(
    scanBatchWrites(
      'x.ts',
      `const batchTable = kind === 'inventory' ? 'inventory_batches' : 'pharmacy_batches';\nawait trx.insertInto(batchTable).values(v).execute();`,
    ),
    { 'x.ts:insertInto:dynamic:batchTable': 1 },
    'scanner must catch dynamic table variable',
  );
  assert.deepEqual(
    scanBatchWrites('x.ts', 'await sql`UPDATE pharmacy_batches SET quantity = 0`.execute(trx);'),
    { 'x.ts:raw:update:pharmacy_batches': 1 },
    'scanner must catch raw SQL update',
  );
  assert.deepEqual(
    scanBatchWrites('x.ts', `await trx.selectFrom('inventory_batches').selectAll().execute();`),
    {},
    'reads are not writes',
  );

  const found = guardScan();
  assert.deepEqual(
    found,
    EXCEPTIONS,
    `direct batch-ledger writes outside batch-ledger-writer must equal the pinned shrink-only exceptions exactly; found ${JSON.stringify(found)}`,
  );

  // The writer itself holds the only write sites, pinned per op.
  const writerSource = fs.readFileSync(path.join(SRC_ROOT, WRITER_REL), 'utf8');
  const writerWrites = [...writerSource.matchAll(/\.(insertInto|updateTable|deleteFrom)\(assertTable\(table\)\)/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(
    writerWrites.sort(),
    ['deleteFrom', 'insertInto', 'insertInto', 'insertInto', 'updateTable', 'updateTable', 'updateTable'],
    'writer write-site shape changed; update this pin deliberately',
  );
}

async function assertBehavior(): Promise<void> {
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE product_location_stock (
      tenant_id text, product_id bigint, location_id bigint, quantity numeric);
    CREATE TABLE inventory_batches (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      batch_number text, expiry_date date, quantity numeric, unit_cost numeric,
      location_id bigint, supplier_name text, status text, notes text,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE pharmacy_batches (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      drug_id bigint, batch_number text, expiry_date varchar(30), quantity numeric,
      unit_cost numeric, location_id bigint, supplier_name text, status text, notes text,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    INSERT INTO product_location_stock VALUES ('t1', 10, 5, 30), ('t1', 11, 5, 12);
  `);

  const batchSum = async (table: string, productId: number): Promise<number> => {
    const row = await sql<{ total: string }>`
      SELECT COALESCE(SUM(quantity), 0) AS total FROM ${sql.table(table)}
      WHERE tenant_id = 't1' AND product_id = ${productId} AND location_id = 5`.execute(db);
    return Number(row.rows[0].total);
  };
  const locationQty = async (productId: number): Promise<number> => {
    const row = await sql<{ quantity: string }>`
      SELECT quantity FROM product_location_stock
      WHERE tenant_id = 't1' AND product_id = ${productId} AND location_id = 5`.execute(db);
    return Number(row.rows[0].quantity);
  };

  // Purchase-receipt shape on both ledgers: batches sum to location stock.
  const invId = await insertBatchRowReturningId(db, 'inventory_batches', {
    tenant_id: 't1',
    account_id: 'a1',
    product_id: 10,
    batch_number: 'B1',
    expiry_date: '2027-01-01',
    quantity: 30,
    unit_cost: 2,
    location_id: 5,
    supplier_name: null,
    status: 'active',
    notes: null,
  });
  assert.ok(invId > 0);
  const phaRow: any = await insertBatchRowReturningAll(db, 'pharmacy_batches', {
    tenant_id: 't1',
    account_id: 'a1',
    product_id: 11,
    drug_id: 7,
    batch_number: 'P1',
    expiry_date: '2027-01-01',
    quantity: 12,
    unit_cost: 3,
    location_id: 5,
    supplier_name: null,
    status: 'active',
    notes: null,
  });
  assert.equal(await batchSum('inventory_batches', 10), await locationQty(10));
  assert.equal(await batchSum('pharmacy_batches', 11), await locationQty(11));

  // Sale-deduct shape: batch and location stock move together.
  await updateBatchRow(db, 'inventory_batches', 't1', invId, {
    quantity: 25,
    status: 'active',
    updated_at: sql`NOW()`,
  });
  await sql`UPDATE product_location_stock SET quantity = 25 WHERE product_id = 10`.execute(db);
  assert.equal(await batchSum('inventory_batches', 10), await locationQty(10));

  // Return-restore shape via returning-all update.
  const restored: any = await updateBatchRowReturningAll(db, 'pharmacy_batches', 't1', Number(phaRow.id), {
    quantity: 12,
    status: 'active',
    updated_at: sql`NOW()`,
  });
  assert.equal(Number(restored.quantity), 12);

  // Status sweep by ids + tenant-scoped delete (wipe shape).
  await insertBatchRow(db, 'inventory_batches', {
    tenant_id: 't2',
    account_id: 'a2',
    product_id: 10,
    batch_number: 'BX',
    expiry_date: null,
    quantity: 1,
    unit_cost: 1,
    location_id: 5,
    supplier_name: null,
    status: 'in_transit',
    notes: null,
  });
  await updateBatchRowsByIds(db, 'inventory_batches', 't1', [invId], { status: 'active', updated_at: sql`NOW()` });
  await deleteTenantBatchRows(db, 'inventory_batches', 't2');
  assert.equal(await batchSum('inventory_batches', 10), 25, 't2 wipe must not touch t1 batches');

  // Fail-closed: nothing is written on invalid input.
  await assert.rejects(
    () => updateBatchRow(db, 'inventory_batches', 't1', invId, { quantity: -1 }),
    /quantity must be finite and >= 0/,
  );
  await assert.rejects(() => updateBatchRow(db, 'inventory_batches', '', invId, { quantity: 1 }), /non-empty tenantId/);
  await assert.rejects(
    () => updateBatchRow(db, 'inventory_batches', 't1', invId, { tenant_id: 't9', quantity: 1 } as any),
    /may not mutate id\/tenant_id/,
  );
  await assert.rejects(
    () => insertBatchRow(db, 'products' as any, { tenant_id: 't1', quantity: 1 }),
    /Unknown batch ledger table/,
  );
  assert.equal(await batchSum('inventory_batches', 10), 25, 'rejected writes must leave batches untouched');

  await db.destroy();
  await pg.close();
}

async function main(): Promise<void> {
  assertGuard();
  await assertBehavior();
  console.log('batch-ledger-writer.spec: OK (guard exact-pin + both-table behavior)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

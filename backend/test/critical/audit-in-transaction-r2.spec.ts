/*
 * Core Pack 2 round 2, axis 4: audit rows for the remaining critical
 * money/POS paths commit inside the business transaction (the round-1
 * purchases logWithExecutor pattern), never after it.
 *
 * Converted sites: sale create / edit / cancel / payment-adjustment,
 * held-sale save / delete / clear, POS audit events (all 9 branches),
 * return create, treasury expense create / cancel / transfer, and
 * installment plan create / payment (which wrote no audit row before).
 *
 * What this pins, driving the real code on PGlite:
 * 1. Held-sale delete with a throwing audit writer rejects AND the
 *    held sale, its items and the POS event all roll back with it
 *    (previously the delete committed, then the audit error surfaced).
 * 2. The same delete with a working audit writer commits the delete,
 *    the pos_audit_events row and the audit_logs row together.
 * 3. A POS cart_remove event with a throwing audit writer rejects and
 *    leaves NO pos_audit_events row; with a working writer both rows
 *    exist.
 * 4. Source guard: no `.audit.log(` call remains under sales, returns
 *    or treasury — every site goes through logWithExecutor on the
 *    caller's transaction (or, for installments, the optional writer
 *    inside its transaction).
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuditService } from '../../src/core/audit/audit.service';
import { HeldSalesService } from '../../src/modules/sales/services/sales-held.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { executeLogPosAuditEvent } from '../../src/modules/sales/services/sales-pos-audit.helper';

const TENANT = 't-audit-r2';
const ACCOUNT = 'a-audit-r2';
const AUTH = {
  userId: 2,
  sessionId: 'sess-cashier',
  username: 'cashier1',
  role: 'cashier',
  permissions: ['sales'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

const throwingAudit = {
  log: async () => {
    throw new Error('audit store down');
  },
  logWithExecutor: async () => {
    throw new Error('audit store down');
  },
} as unknown as AuditService;

async function count(db: Kysely<Database>, table: string): Promise<number> {
  const rows = await sql<{ n: string }>`SELECT COUNT(*) AS n FROM ${sql.table(table)}`.execute(db);
  return Number(rows.rows[0].n);
}

function sourceGuard(): void {
  const roots = ['src/modules/sales', 'src/modules/returns', 'src/modules/treasury'];
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith('.ts') && /\.audit\.log\(/.test(readFileSync(path, 'utf8'))) offenders.push(path);
    }
  };
  for (const root of roots) walk(join(process.cwd(), root));
  assert.deepEqual(offenders, [], `post-commit audit.log sites remain: ${offenders.join(', ')}`);
}

async function main(): Promise<void> {
  sourceGuard();

  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE held_sales (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, created_by bigint, branch_id bigint,
        discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, table_number text, created_at timestamptz DEFAULT NOW()
      );
      CREATE TABLE held_sale_items (
        id bigserial PRIMARY KEY, tenant_id text, held_sale_id bigint REFERENCES held_sales(id) ON DELETE CASCADE,
        product_id bigint, product_name text, qty numeric, unit_price numeric, unit_name text
      );
      CREATE TABLE pos_audit_events (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint,
        sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW()
      );
      CREATE TABLE audit_logs (
        id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text,
        created_by bigint, impersonated_by bigint, idempotency_key text, tenant_id text, account_id text,
        created_at timestamptz DEFAULT NOW()
      );
      INSERT INTO held_sales (id, tenant_id, account_id, created_by, branch_id, discount, delivery_fee)
      VALUES (101, '${TENANT}', '${ACCOUNT}', 2, 1, 0, 0);
      INSERT INTO held_sale_items (tenant_id, held_sale_id, product_id, product_name, qty, unit_price, unit_name)
      VALUES ('${TENANT}', 101, 5, 'Milk', 3, 40, 'علبة');
    `);

    const authz = new SalesAuthorizationService(db);
    const heldWith = (audit: AuditService) =>
      new HeldSalesService({
        db,
        tx: new TransactionHelper(),
        audit,
        authz,
        query: { listHeldSales: async () => ({ heldSales: [] }) },
      } as unknown as ConstructorParameters<typeof HeldSalesService>[0]);

    // 1. Audit failure rolls the held-sale delete back entirely.
    await assert.rejects(heldWith(throwingAudit).deleteHeldSale(101, AUTH, { recalled: false }), /audit store down/);
    assert.equal(await count(db, 'held_sales'), 1, 'held sale survives the audit failure');
    assert.equal(await count(db, 'held_sale_items'), 1, 'held items survive the audit failure');
    assert.equal(await count(db, 'pos_audit_events'), 0, 'no POS event committed without its audit row');
    assert.equal(await count(db, 'audit_logs'), 0);

    // 2. Working audit: delete + POS event + audit row commit together.
    await heldWith(new AuditService(db)).deleteHeldSale(101, AUTH, { recalled: false });
    assert.equal(await count(db, 'held_sales'), 0);
    assert.equal(await count(db, 'pos_audit_events'), 1);
    assert.equal(await count(db, 'audit_logs'), 1);

    // 3. POS cart_remove: audit failure leaves no POS event behind.
    const posDeps = (audit: AuditService) =>
      ({
        db,
        tx: new TransactionHelper(),
        audit,
        authz,
        logger: { warn: () => undefined },
        resolveMoneyDigits: async () => 2,
        roundAmount: (amount: number) => Math.round(amount * 100) / 100,
      }) as unknown as Parameters<typeof executeLogPosAuditEvent>[0];
    const payload = {
      eventType: 'cart_remove',
      productId: 5,
      productName: 'Milk',
      qty: 1,
      unitPrice: 40,
      total: 80,
      cartItemsCount: 2,
    } as unknown as Parameters<typeof executeLogPosAuditEvent>[1];

    await assert.rejects(executeLogPosAuditEvent(posDeps(throwingAudit), payload, AUTH), /audit store down/);
    assert.equal(await count(db, 'pos_audit_events'), 1, 'failed POS event rolled back with its audit row');
    assert.equal(await count(db, 'audit_logs'), 1);

    await executeLogPosAuditEvent(posDeps(new AuditService(db)), payload, AUTH);
    assert.equal(await count(db, 'pos_audit_events'), 2);
    assert.equal(await count(db, 'audit_logs'), 2);
  } finally {
    await db.destroy();
  }
  console.log('audit-in-transaction-r2.spec.ts: ALL TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

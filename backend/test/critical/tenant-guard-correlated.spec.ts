/*
 * TenantGuard correlated/derived scope (2026-12-22 hotfix): a raw
 * subquery correlated to a guaranteed-scoped outer alias is scoped
 * (x.tenant_id = outer.tenant_id with outer = session tenant), a
 * fully-scoped derived table projecting tenant_id is a scoped alias,
 * and CASE depth does not leak into a subquery frame. Unscoped or
 * other-tenant outer aliases still violate — value equality is not
 * weakened.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely, PostgresDialect, sql } from 'kysely';
import type { Database } from '../../src/database/database.types';
import { findTenantGuardViolations } from '../../src/database/tenant-guard-kysely.plugin';

const pool = {
  connect: async () => ({ query: async () => ({ rows: [] }), release: () => undefined }),
  end: async () => undefined,
};
const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: pool as never }) }) as any;
const T = 'tenant-a';
const tablesOf = (builder: any) => {
  let node: any;
  try {
    node = builder.compile().query;
  } catch {
    node = builder.toOperationNode();
  }
  return findTenantGuardViolations(node, T)
    .map((v) => v.table)
    .sort();
};

function main(): void {
  // Delivery-reps shape: correlated raw subqueries, qualified outer.
  assert.deepEqual(
    tablesOf(
      db
        .selectFrom('delivery_representatives as dr')
        .select([
          sql`coalesce((SELECT fv.plate_number FROM fleet_vehicle_drivers fvd JOIN fleet_vehicles fv ON fv.id = fvd.vehicle_id AND fv.tenant_id = fvd.tenant_id WHERE fvd.rep_id = dr.id AND fvd.tenant_id = dr.tenant_id LIMIT 1), (SELECT fv2.plate_number FROM fleet_vehicles fv2 WHERE fv2.assigned_rep_id = dr.id AND fv2.tenant_id = dr.tenant_id LIMIT 1))`.as(
            'vehicle_plate',
          ),
        ])
        .where('dr.tenant_id', '=', T),
    ),
    [],
  );
  // Same shape with the legacy unqualified tenant predicate.
  assert.deepEqual(
    tablesOf(
      db
        .selectFrom('delivery_representatives as dr')
        .select([
          sql`(SELECT fv2.plate_number FROM fleet_vehicles fv2 WHERE fv2.tenant_id = dr.tenant_id LIMIT 1)`.as('p'),
        ])
        .where(sql`tenant_id = ${T}`),
    ),
    [],
  );
  // Unscoped / other-tenant outer alias scopes nothing.
  assert.ok(
    tablesOf(
      db
        .selectFrom('delivery_representatives as dr')
        .select([
          sql`(SELECT fv2.plate_number FROM fleet_vehicles fv2 WHERE fv2.tenant_id = dr.tenant_id LIMIT 1)`.as('p'),
        ]),
    ).includes('fleet_vehicles'),
  );
  assert.ok(
    tablesOf(
      db
        .selectFrom('delivery_representatives as dr')
        .select([
          sql`(SELECT fv2.plate_number FROM fleet_vehicles fv2 WHERE fv2.tenant_id = dr.tenant_id LIMIT 1)`.as('p'),
        ])
        .where('dr.tenant_id', '=', 'tenant-b'),
    ).includes('fleet_vehicles'),
  );
  // Journal shape: correlated lines + joined cost centre.
  assert.deepEqual(
    tablesOf(
      db
        .selectFrom('journal_entries as je')
        .select([
          'je.id',
          sql`(select cc.name from journal_entry_lines l join cost_centers cc on cc.id = l.cost_center_id and cc.tenant_id = l.tenant_id where l.journal_entry_id = je.id and l.tenant_id = je.tenant_id limit 1)`.as(
            'cc',
          ),
        ])
        .where('je.tenant_id', '=', T),
    ),
    [],
  );
  // EXISTS fragment in a structured where.
  assert.deepEqual(
    tablesOf(
      db
        .selectFrom('sales')
        .selectAll()
        .where('sales.tenant_id', '=', T)
        .where(
          sql`NOT EXISTS (SELECT 1 FROM van_sales_trips vt WHERE vt.id = sales.van_trip_id AND vt.tenant_id = sales.tenant_id)`,
        ),
    ),
    [],
  );
  // Derived tables: CTE and FROM subquery, scoped and unscoped.
  assert.deepEqual(
    tablesOf(
      sql`WITH x AS (SELECT * FROM sales s WHERE s.tenant_id = ${T}) SELECT * FROM x JOIN sale_items si ON si.sale_id = x.id AND si.tenant_id = x.tenant_id`,
    ),
    [],
  );
  assert.ok(
    tablesOf(
      sql`WITH x AS (SELECT * FROM sales) SELECT * FROM x JOIN sale_items si ON si.sale_id = x.id AND si.tenant_id = x.tenant_id`,
    ).includes('sale_items'),
  );
  assert.deepEqual(
    tablesOf(
      sql`SELECT * FROM (SELECT * FROM sales s WHERE s.tenant_id = ${T}) s JOIN sale_items si ON si.sale_id = s.id AND si.tenant_id = s.tenant_id`,
    ),
    [],
  );
  // CASE around a correlated subquery: case depth stays in its frame.
  assert.deepEqual(
    tablesOf(
      sql`SELECT CASE WHEN cs.id > 0 THEN COALESCE((SELECT SUM(s.total) FROM sales s WHERE s.tenant_id = cs.tenant_id), 0) ELSE 0 END FROM cashier_shifts cs WHERE cs.tenant_id = ${T}`,
    ),
    [],
  );
  // CASE-conditional tenant equality still scopes nothing.
  assert.ok(
    tablesOf(sql`SELECT * FROM sales s WHERE CASE WHEN s.id > 0 THEN s.tenant_id = ${T} ELSE true END`).includes(
      'sales',
    ),
  );
  console.log('tenant-guard correlated/derived checks passed');
}

main();

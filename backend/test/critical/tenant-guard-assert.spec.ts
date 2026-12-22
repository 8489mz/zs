/*
 * Prompt 2 (2026-12-20 closure): TenantGuard zero violations, assert-ready.
 *
 * Behavioural pins, all against the real plugin + real service paths:
 *  1. JOIN depth: every tenant table in a JOIN needs its own tenant_id
 *     filter/onRef — scoping only one side is a violation in assert mode.
 *  2. RawNode false positives: to_regclass('...') metadata probes and
 *     short aliases (po) never count as table touches; raw tables are
 *     matched in table context only (FROM/JOIN/INTO/UPDATE/DELETE FROM),
 *     and a raw tenant_id in the SELECT list does not scope anything.
 *  3. Dashboard/home core paths (compile-only): the fixed reports raw
 *     CTE (sales_src qualified + sale_payments/return_documents),
 *     inventory locations EXISTS, location categories/products joins
 *     and manager customers/products joins pass with zero violations,
 *     while each unscoped variant fails on exactly the dropped table.
 *  4. Live paths under TenantGuardKyselyPlugin('assert') on PGlite:
 *     bootstrap-admin initialized check, the five Oracle-log schedulers
 *     (all-tenant fetch wrapped, per-tenant work tenant_id-bound),
 *     public RFQ token lookup, marketplace webhook relay.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import type { Database } from '../../src/database/database.types';
import { TenantGuardKyselyPlugin, findTenantGuardViolations } from '../../src/database/tenant-guard-kysely.plugin';
import { runWithTenantScope } from '../../src/core/tenant/tenant-scope.storage';
import { BootstrapAdminService } from '../../src/core/auth/services/bootstrap-admin.service';
import { FixedAssetsSchedulerService } from '../../src/modules/accounting/services/fixed-assets-scheduler.service';
import { ReorderingSchedulerService } from '../../src/modules/inventory/services/reordering-scheduler.service';
import { InTransitAgingMonitorService } from '../../src/modules/inventory/services/in-transit-aging-monitor.service';
import { MaritimeAutomationSchedulerService } from '../../src/modules/maritime-freight/maritime-automation-scheduler.service';
import { StorefrontCustomerOrdersService } from '../../src/modules/storefront/services/storefront-customer-orders.service';
import { MaritimeFreightPublicPortalService } from '../../src/modules/maritime-freight/maritime-freight-public-portal.service';

// Compile-only Kysely (never connects): real operation nodes, no DB.
const compileDb = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: {
      connect: async () => ({ query: async () => ({ rows: [] }), release: () => undefined }) as never,
      end: async () => undefined,
    } as never,
  }),
});
const violationsOf = (builder: { compile: () => { query: never } }) =>
  findTenantGuardViolations(builder.compile().query);
const tablesOf = (builder: { compile: () => { query: never } }) =>
  violationsOf(builder)
    .map((v) => v.table)
    .sort();
const rawTablesOf = (raw: ReturnType<typeof sql>) =>
  findTenantGuardViolations(raw.toOperationNode() as never)
    .map((v) => v.table)
    .sort();

async function main(): Promise<void> {
  // ---- 1. JOIN depth (structured) ----
  const oneSideScoped = compileDb
    .selectFrom('sales')
    .innerJoin('sale_items', 'sale_items.sale_id', 'sales.id')
    .selectAll()
    .where('sales.tenant_id', '=', 't1');
  assert.deepEqual(tablesOf(oneSideScoped as never), ['sale_items'], 'JOIN with only one side scoped must fail');
  const assertPlugin = new TenantGuardKyselyPlugin('assert');
  assert.throws(
    () =>
      runWithTenantScope({ tenantId: 't1' }, () =>
        assertPlugin.transformQuery({ node: oneSideScoped.compile().query } as never),
      ),
    /tenant table "sale_items" without a tenant_id predicate/,
    'assert mode must throw on the unscoped JOIN side',
  );

  const bothScoped = compileDb
    .selectFrom('sales')
    .innerJoin('sale_items', 'sale_items.sale_id', 'sales.id')
    .selectAll()
    .where('sales.tenant_id', '=', 't1')
    .where('sale_items.tenant_id', '=', 't1');
  assert.deepEqual(tablesOf(bothScoped as never), [], 'both JOIN sides tenant-scoped passes');

  const onRefScoped = compileDb
    .selectFrom('sales')
    .innerJoin('sale_items', (join) =>
      join.onRef('sale_items.sale_id', '=', 'sales.id').onRef('sale_items.tenant_id', '=', 'sales.tenant_id'),
    )
    .selectAll()
    .where('sales.tenant_id', '=', 't1');
  assert.deepEqual(tablesOf(onRefScoped as never), [], 'JOIN onRef tenant_id scopes the joined table');

  const aliased = compileDb
    .selectFrom('sales as s')
    .leftJoin('customers as c', (join) => join.onRef('c.id', '=', 's.customer_id').on('c.tenant_id', '=', 't1'))
    .selectAll()
    .where('s.tenant_id', '=', 't1');
  assert.deepEqual(tablesOf(aliased as never), [], 'aliased JOIN scoped by alias passes');

  const aliasedWrongSide = compileDb
    .selectFrom('sales as s')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .selectAll()
    .where('s.tenant_id', '=', 't1');
  assert.deepEqual(tablesOf(aliasedWrongSide as never), ['customers'], 'aliased JOIN without c.tenant_id fails');

  // Unqualified tenant_id cannot scope a multi-tenant-table query.
  const unqualifiedJoin = compileDb
    .selectFrom('sales')
    .innerJoin('sale_items', 'sale_items.sale_id', 'sales.id')
    .selectAll()
    .where('tenant_id', '=', 't1');
  assert.deepEqual(
    tablesOf(unqualifiedJoin as never),
    ['sale_items', 'sales'],
    'unqualified tenant_id scopes neither side of a tenant JOIN',
  );
  // ...but still scopes a single-table query (the common legacy shape).
  assert.deepEqual(
    tablesOf(compileDb.selectFrom('sales').selectAll().where('tenant_id', '=', 't1') as never),
    [],
    'unqualified tenant_id scopes a single tenant table',
  );
  // Raw predicate fragment inside a structured where counts for its table.
  assert.deepEqual(
    tablesOf(
      compileDb
        .selectFrom('sales')
        .selectAll()
        .where(sql<boolean>`tenant_id = ${'t1'}`) as never,
    ),
    [],
    'raw tenant_id predicate fragment scopes its structured table',
  );
  // EXISTS subquery: the inner tenant table needs its own scope.
  const existsUnscoped = compileDb
    .selectFrom('products as p')
    .selectAll()
    .where('p.tenant_id', '=', 't1')
    .where(sql<boolean>`exists (select 1 from product_offers po where po.product_id = p.id and po.is_active = true)`);
  assert.deepEqual(tablesOf(existsUnscoped as never), ['product_offers'], 'unscoped EXISTS tenant table fails');
  const existsScoped = compileDb
    .selectFrom('products as p')
    .selectAll()
    .where('p.tenant_id', '=', 't1')
    .where(
      sql<boolean>`exists (select 1 from product_offers po where po.product_id = p.id and po.tenant_id = ${'t1'})`,
    );
  assert.deepEqual(tablesOf(existsScoped as never), [], 'tenant-scoped EXISTS passes');

  // ---- 2. RawNode table-context only ----
  assert.deepEqual(
    rawTablesOf(sql`select to_regclass('public.van_field_returns')::text as tbl`),
    [],
    'to_regclass metadata probe is not a table touch',
  );
  assert.deepEqual(
    rawTablesOf(
      sql`select (to_regclass('warehouse_bins') is not null) as has_bins, (to_regclass('product_bin_allocations') is not null) as has_allocs`,
    ),
    [],
    'batched to_regclass probes are not table touches',
  );
  assert.deepEqual(
    rawTablesOf(sql`select * from product_offers po where po.tenant_id = ${'t1'}`),
    [],
    'raw alias po scoped by po.tenant_id passes',
  );
  assert.deepEqual(
    rawTablesOf(sql`select * from product_offers po where po.is_active = true`),
    ['product_offers'],
    'raw unscoped table reports the table, never the alias po',
  );
  assert.deepEqual(
    rawTablesOf(sql`select po, note from sales where tenant_id = ${'t1'} and note = 'sale_items'`),
    [],
    'short column/alias names and string literals are not table touches',
  );
  assert.deepEqual(
    rawTablesOf(sql`select s.tenant_id from sales s where s.id = ${1}`),
    ['sales'],
    'tenant_id in the SELECT list does not scope the query',
  );
  assert.deepEqual(
    rawTablesOf(sql`select * from sales s join sale_items si on si.sale_id = s.id where s.tenant_id = ${'t1'}`),
    ['sale_items'],
    'raw JOIN with only one side scoped fails on the other side',
  );
  assert.deepEqual(
    rawTablesOf(
      sql`select * from sales s join sale_items si on si.sale_id = s.id and si.tenant_id = s.tenant_id where s.tenant_id = ${'t1'}`,
    ),
    [],
    'raw JOIN tenant_id in ON scopes the joined table',
  );
  assert.deepEqual(
    rawTablesOf(sql`insert into sales (tenant_id, total) values (${'t1'}, ${10})`),
    [],
    'raw insert with tenant_id column passes',
  );
  assert.deepEqual(
    rawTablesOf(sql`insert into sales (total) values (${10})`),
    ['sales'],
    'raw insert without tenant_id fails',
  );
  // Prompt 2 (C1): NOT IN / inequality is not a tenant scope. The
  // bootstrap rogue-user cleanup that uses this shape runs inside an
  // explicit runWithoutTenantScope bypass, never as a scoped query.
  assert.deepEqual(
    rawTablesOf(sql`update users set role = 'admin' where role = 'super_admin' and tenant_id not in (${'zs'})`),
    ['users'],
    'raw update with tenant_id NOT IN does not scope',
  );
  assert.deepEqual(
    rawTablesOf(sql`delete from sessions where expires_at < now()`),
    ['sessions'],
    'raw unscoped delete fails',
  );
  assert.deepEqual(
    rawTablesOf(sql`select * from sales s, customers c where s.tenant_id = ${'t1'}`),
    ['customers'],
    'comma-join tenant table needs its own scope',
  );

  // ---- 3. Dashboard/home core paths: fixed shapes pass, unscoped fail ----
  // 3a. Reports dashboard payment-breakdown raw CTE (reports.service):
  // sales is aliased sales_src with a qualified tenant predicate, and
  // sale_payments / return_documents each carry their own sp./rd. scope.
  const reportsCte = sql`
    with scoped_sales as (
      select id, total, paid_amount, payment_type, payment_channel, customer_id,
        case when payment_type = 'cash' and payment_channel = 'cash'
          and (van_trip_id is not null or collection_status = 'prepaid_by_rep')
          then total else 0 end as van_cash_amount
      from sales as sales_src
      where sales_src.tenant_id = ${'t1'} and sales_src.status = 'posted'
        and created_at >= ${new Date('2026-12-01T00:00:00Z')}
        and created_at <= ${new Date('2026-12-21T00:00:00Z')}
    ), tenders as (
      select sp.sale_id, sum(sp.amount) as paid
      from sale_payments sp
      join scoped_sales s on s.id = sp.sale_id
      where sp.tenant_id = ${'t1'}
      group by sp.sale_id
    ), return_liability as (
      select rd.invoice_id, sum(rd.total) as reversed
      from return_documents rd
      join scoped_sales s on s.id = rd.invoice_id
      where rd.tenant_id = ${'t1'} and rd.return_type = 'sale'
      group by rd.invoice_id
    )
    select coalesce(sum(t.paid), 0) as cash, coalesce(sum(r.reversed), 0) as credit
    from scoped_sales s
    left join tenders t on t.sale_id = s.id
    left join return_liability r on r.invoice_id = s.id
  `;
  assert.deepEqual(rawTablesOf(reportsCte), [], 'fixed reports raw CTE has zero violations');
  assert.doesNotThrow(
    () =>
      runWithTenantScope({ tenantId: 't1' }, () =>
        assertPlugin.transformQuery({ node: reportsCte.toOperationNode() } as never),
      ),
    'assert mode accepts the fixed reports raw CTE',
  );
  // Pre-fix shape: unqualified tenant_id on unaliased sales scopes nothing
  // once sale_payments/return_documents join the same raw statement.
  assert.deepEqual(
    rawTablesOf(sql`
      with scoped_sales as (
        select id, total from sales where tenant_id = ${'t1'} and status = 'posted'
      ), tenders as (
        select sp.sale_id, sum(sp.amount) as paid from sale_payments sp
        join scoped_sales s on s.id = sp.sale_id where sp.tenant_id = ${'t1'} group by sp.sale_id
      ), return_liability as (
        select rd.invoice_id, sum(rd.total) as reversed from return_documents rd
        join scoped_sales s on s.id = rd.invoice_id
        where rd.tenant_id = ${'t1'} and rd.return_type = 'sale' group by rd.invoice_id
      )
      select * from scoped_sales s
      left join tenders t on t.sale_id = s.id
      left join return_liability r on r.invoice_id = s.id
    `),
    ['sales'],
    'unqualified tenant_id on sales in the reports CTE fails on sales',
  );
  assert.deepEqual(
    rawTablesOf(sql`
      with scoped_sales as (
        select id, total from sales as sales_src
        where sales_src.tenant_id = ${'t1'} and sales_src.status = 'posted'
      ), tenders as (
        select sp.sale_id, sum(sp.amount) as paid from sale_payments sp
        join scoped_sales s on s.id = sp.sale_id group by sp.sale_id
      )
      select * from scoped_sales s left join tenders t on t.sale_id = s.id
    `),
    ['sale_payments'],
    'reports CTE without sp.tenant_id fails on sale_payments',
  );
  assert.deepEqual(
    rawTablesOf(sql`
      with scoped_sales as (
        select id, total from sales as sales_src
        where sales_src.tenant_id = ${'t1'} and sales_src.status = 'posted'
      ), return_liability as (
        select rd.invoice_id, sum(rd.total) as reversed from return_documents rd
        join scoped_sales s on s.id = rd.invoice_id where rd.return_type = 'sale' group by rd.invoice_id
      )
      select * from scoped_sales s left join return_liability r on r.invoice_id = s.id
    `),
    ['return_documents'],
    'reports CTE without rd.tenant_id fails on return_documents',
  );

  // 3a2. Live warn inventory after PR #22 (2026-12-21): unqualified
  // tenant_id inside scalar subqueries / ledger subquery scopes nothing
  // in a multi-table raw statement; qualified per-table predicates pass,
  // and the unqualified shapes still fail (leak refusal unchanged).
  assert.deepEqual(
    rawTablesOf(sql`
      select (select count(*) from hr_employees where tenant_id = ${'t1'}) as a,
             (select count(*) from hr_employee_loans where tenant_id = ${'t1'}) as b
    `),
    ['hr_employee_loans', 'hr_employees'],
    'unqualified tenant_id in HR summary subqueries fails',
  );
  assert.deepEqual(
    rawTablesOf(sql`
      select (select count(*) from hr_employees where hr_employees.tenant_id = ${'t1'}) as a,
             (select count(*) from hr_employee_loans where hr_employee_loans.tenant_id = ${'t1'}) as b
    `),
    [],
    'qualified tenant_id in HR summary subqueries passes',
  );
  assert.deepEqual(
    rawTablesOf(sql`
      select p.id from customers p
      left join (select customer_id, sum(amount) as bal from customer_ledger lt
                 where lt.tenant_id = ${'t1'} group by customer_id) l on l.customer_id = p.id
      where p.tenant_id = ${'t1'}
    `),
    [],
    'partner balances ledger subquery qualified by alias passes',
  );
  assert.deepEqual(
    rawTablesOf(sql`
      select ex.id from hr_attendance_exceptions ex
      join hr_employees e on e.id = ex.employee_id and e.tenant_id = ex.tenant_id
      where e.tenant_id = ${'t1'}
    `),
    [],
    'attendance exceptions join tenant-bound on both sides passes',
  );
  assert.deepEqual(
    rawTablesOf(sql`
      select r.id from hr_payroll_runs r
      left join hr_payroll_run_items i on i.run_id = r.id and i.status <> 'excluded'
      where r.tenant_id = ${'t1'}
    `),
    ['hr_payroll_run_items'],
    'payroll items join without i.tenant_id fails',
  );

  // 3b. Inventory locations (listLocations / getAdvancedOverview share the
  // EXISTS shape): product_location_stock inside EXISTS is tenant-bound to
  // the outer stock_locations row, branches is scoped in the JOIN ON.
  const locationsFixed = compileDb
    .selectFrom('stock_locations as l')
    .leftJoin('branches as b', (join) => join.onRef('b.id', '=', 'l.branch_id').on(sql<boolean>`b.tenant_id = ${'t1'}`))
    .select(['l.id', 'l.name', 'l.code', 'l.branch_id', 'b.name as branch_name', 'l.is_active', 'l.location_type'])
    .where(sql<boolean>`l.tenant_id = ${'t1'}`)
    .where((eb) =>
      eb.or([
        eb('l.is_active', '=', true),
        eb.exists(
          eb
            .selectFrom('product_location_stock as s')
            .select('s.id')
            .whereRef('s.location_id', '=', 'l.id')
            .whereRef('s.tenant_id', '=', 'l.tenant_id')
            .where('s.qty', '>', 0),
        ),
      ]),
    )
    .orderBy('l.id', 'asc');
  assert.deepEqual(tablesOf(locationsFixed as never), [], 'fixed inventory locations EXISTS has zero violations');
  assert.doesNotThrow(
    () =>
      runWithTenantScope({ tenantId: 't1' }, () =>
        assertPlugin.transformQuery({ node: locationsFixed.compile().query } as never),
      ),
    'assert mode accepts the fixed inventory locations query',
  );
  const locationsUnscopedExists = compileDb
    .selectFrom('stock_locations as l')
    .select(['l.id', 'l.name'])
    .where(sql<boolean>`l.tenant_id = ${'t1'}`)
    .where((eb) =>
      eb.or([
        eb('l.is_active', '=', true),
        eb.exists(
          eb
            .selectFrom('product_location_stock as s')
            .select('s.id')
            .whereRef('s.location_id', '=', 'l.id')
            .where('s.qty', '>', 0),
        ),
      ]),
    );
  assert.deepEqual(
    tablesOf(locationsUnscopedExists as never),
    ['product_location_stock'],
    'locations EXISTS without s.tenant_id fails on product_location_stock',
  );

  // 3c. Location categories: product_categories -> products ->
  // product_location_stock, each JOIN tenant-bound via onRef.
  const locationCategoriesFixed = compileDb
    .selectFrom('product_categories as c')
    .leftJoin('products as p', (join) =>
      join.onRef('p.category_id', '=', 'c.id').onRef('p.tenant_id', '=', 'c.tenant_id'),
    )
    .leftJoin('product_location_stock as s', (join) =>
      join.onRef('s.product_id', '=', 'p.id').onRef('s.tenant_id', '=', 'p.tenant_id').on('s.location_id', '=', 1),
    )
    .select([
      'c.id',
      'c.name',
      sql<number>`COUNT(s.product_id)`.as('assignedProductCount'),
      sql<number>`SUM(CASE WHEN s.qty > 0 THEN 1 ELSE 0 END)`.as('positiveStockProductCount'),
    ])
    .where('c.is_active', '=', true)
    .where('c.tenant_id', '=', 't1')
    .where('c.account_id', '=', 't1')
    .groupBy(['c.id', 'c.name'])
    .orderBy('c.name');
  assert.deepEqual(
    tablesOf(locationCategoriesFixed as never),
    [],
    'fixed location categories joins have zero violations',
  );
  const locationCategoriesUnscoped = compileDb
    .selectFrom('product_categories as c')
    .leftJoin('products as p', 'p.category_id', 'c.id')
    .leftJoin('product_location_stock as s', (join) =>
      join.onRef('s.product_id', '=', 'p.id').on('s.location_id', '=', 1),
    )
    .select(['c.id', 'c.name'])
    .where('c.is_active', '=', true)
    .where('c.tenant_id', '=', 't1')
    .groupBy(['c.id', 'c.name']);
  assert.deepEqual(
    tablesOf(locationCategoriesUnscoped as never),
    ['product_location_stock', 'products'],
    'location categories joins without tenant onRefs fail on both joined tables',
  );
  // Sibling fixed inventory joins on the same home paths.
  const locationCategoryProductsFixed = compileDb
    .selectFrom('products as p')
    .innerJoin('product_location_stock as s', (join) =>
      join.onRef('s.product_id', '=', 'p.id').onRef('s.tenant_id', '=', 'p.tenant_id'),
    )
    .select(['p.id', 'p.name', 'p.barcode', 's.qty', 'p.stock_qty'])
    .where('s.location_id', '=', 1)
    .where('p.is_active', '=', true)
    .where('p.tenant_id', '=', 't1')
    .where('p.account_id', '=', 't1');
  assert.deepEqual(
    tablesOf(locationCategoryProductsFixed as never),
    [],
    'fixed location category products join has zero violations',
  );
  const advancedStockCountsFixed = compileDb
    .selectFrom('product_location_stock as pls')
    .innerJoin('products as p', (join) =>
      join.onRef('p.id', '=', 'pls.product_id').onRef('p.tenant_id', '=', 'pls.tenant_id'),
    )
    .select([
      'pls.location_id',
      'p.category_id',
      sql<number>`count(distinct p.id)`.as('productCount'),
      sql<number>`sum(pls.qty * p.cost_price)`.as('inventoryValue'),
    ])
    .where('pls.qty', '>', 0)
    .where('pls.location_id', 'in', [1, 2])
    .where('pls.tenant_id', '=', 't1')
    .where('p.tenant_id', '=', 't1')
    .where('p.account_id', '=', 't1')
    .groupBy(['pls.location_id', 'p.category_id']);
  assert.deepEqual(
    tablesOf(advancedStockCountsFixed as never),
    [],
    'fixed advanced-overview stock counts join has zero violations',
  );

  // 3d. Manager actions/dashboard joins: customers and products are
  // tenant-bound in the JOIN ON, not just via the driving table's filter.
  const managerInstallmentsFixed = compileDb
    .selectFrom('customer_installments as ci')
    .leftJoin('customers as c', (join) =>
      join.onRef('c.id', '=', 'ci.customer_id').onRef('c.tenant_id', '=', 'ci.tenant_id'),
    )
    .select(['ci.id', 'c.name as customer_name', 'ci.customer_id', 'ci.amount', 'ci.due_date', 'ci.installment_number'])
    .where(sql<boolean>`ci.tenant_id = ${'t1'}`)
    .where(sql<boolean>`ci.status in ('pending', 'partially_paid')`)
    .orderBy('ci.due_date', 'asc')
    .limit(30);
  assert.deepEqual(
    tablesOf(managerInstallmentsFixed as never),
    [],
    'fixed manager overdue-installments customers join has zero violations',
  );
  const managerInstallmentsUnscoped = compileDb
    .selectFrom('customer_installments as ci')
    .leftJoin('customers as c', 'c.id', 'ci.customer_id')
    .select(['ci.id', 'c.name as customer_name'])
    .where(sql<boolean>`ci.tenant_id = ${'t1'}`);
  assert.deepEqual(
    tablesOf(managerInstallmentsUnscoped as never),
    ['customers'],
    'manager installments join without c.tenant_id fails on customers',
  );
  const managerPharmacyFixed = compileDb
    .selectFrom('pharmacy_batches as pb')
    .leftJoin('products as p', (join) =>
      join.onRef('p.id', '=', 'pb.product_id').onRef('p.tenant_id', '=', 'pb.tenant_id'),
    )
    .select(['pb.id', 'p.name as product_name', 'pb.batch_number', 'pb.expiry_date', 'pb.quantity'])
    .where(sql<boolean>`pb.tenant_id = ${'t1'}`)
    .where('pb.status', '=', 'active')
    .orderBy('pb.expiry_date', 'asc')
    .limit(30);
  assert.deepEqual(
    tablesOf(managerPharmacyFixed as never),
    [],
    'fixed manager pharmacy-batches products join has zero violations',
  );
  const managerPharmacyUnscoped = compileDb
    .selectFrom('pharmacy_batches as pb')
    .leftJoin('products as p', 'p.id', 'pb.product_id')
    .select(['pb.id', 'p.name as product_name'])
    .where(sql<boolean>`pb.tenant_id = ${'t1'}`);
  assert.deepEqual(
    tablesOf(managerPharmacyUnscoped as never),
    ['products'],
    'manager pharmacy join without p.tenant_id fails on products',
  );
  // Manager dashboard product-stock rows: products -> product_categories
  // plus a sale_items/sales activity subquery, all tenant-bound.
  const managerProductStockFixed = compileDb
    .selectFrom('products as p')
    .leftJoin('product_categories as c', (join) =>
      join.onRef('c.id', '=', 'p.category_id').onRef('c.tenant_id', '=', 'p.tenant_id'),
    )
    .leftJoin(
      (eb) =>
        eb
          .selectFrom('sale_items as si')
          .innerJoin('sales as s', (join) =>
            join.onRef('s.id', '=', 'si.sale_id').onRef('s.tenant_id', '=', 'si.tenant_id'),
          )
          .select([
            'si.product_id',
            sql<Date>`max(s.created_at)`.as('last_sold_at'),
            sql<number>`coalesce(sum(case when s.created_at >= ${new Date('2026-11-21T00:00:00Z')} then si.qty * si.unit_multiplier else 0 end), 0)`.as(
              'sold_qty_30',
            ),
          ])
          .where('s.status', '=', 'posted')
          .where('s.created_at', '>=', new Date('2025-12-21T00:00:00Z'))
          .where('si.product_id', 'is not', null)
          .where(sql<boolean>`${sql.ref('s.tenant_id')} = ${'t1'}`)
          .where(sql<boolean>`${sql.ref('si.tenant_id')} = ${'t1'}`)
          .groupBy('si.product_id')
          .as('sales_activity'),
      (join) => join.onRef('sales_activity.product_id', '=', 'p.id'),
    )
    .select([
      'p.id',
      'p.name',
      'c.name as category_name',
      'p.stock_qty',
      'p.min_stock_qty',
      'p.cost_price',
      'p.retail_price',
      'sales_activity.last_sold_at',
      'sales_activity.sold_qty_30',
    ])
    .where('p.is_active', '=', true)
    .where(sql<boolean>`${sql.ref('p.tenant_id')} = ${'t1'}`);
  assert.deepEqual(
    tablesOf(managerProductStockFixed as never),
    [],
    'fixed manager dashboard product-stock joins have zero violations',
  );
  const managerProductStockUnscoped = compileDb
    .selectFrom('products as p')
    .leftJoin('product_categories as c', 'c.id', 'p.category_id')
    .leftJoin(
      (eb) =>
        eb
          .selectFrom('sale_items as si')
          .innerJoin('sales as s', 's.id', 'si.sale_id')
          .select(['si.product_id', sql<Date>`max(s.created_at)`.as('last_sold_at')])
          .where('s.status', '=', 'posted')
          .where(sql<boolean>`${sql.ref('si.tenant_id')} = ${'t1'}`)
          .groupBy('si.product_id')
          .as('sales_activity'),
      (join) => join.onRef('sales_activity.product_id', '=', 'p.id'),
    )
    .select(['p.id', 'p.name', 'c.name as category_name', 'sales_activity.last_sold_at'])
    .where('p.is_active', '=', true)
    .where(sql<boolean>`${sql.ref('p.tenant_id')} = ${'t1'}`);
  assert.deepEqual(
    tablesOf(managerProductStockUnscoped as never),
    ['product_categories', 'sales'],
    'manager product-stock joins without tenant scopes fail on categories and sales',
  );

  // ---- 4. Live paths under assert on PGlite ----
  const pg = await freshPGlite();
  const assertDb = new Kysely<Database>({
    dialect: new PGliteDialect(pg),
    plugins: [new TenantGuardKyselyPlugin('assert')],
  });
  try {
    await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY, slug text, business_name text, status text DEFAULT 'active',
        owner_name text, owner_phone text, owner_email text, activity_type text DEFAULT 'general',
        trial_starts_at timestamptz, trial_ends_at timestamptz, activated_at timestamptz,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
        plan_id text, extra_features jsonb, country_code text);
      CREATE TABLE users (id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
        username text NOT NULL, role text NOT NULL, password_hash text, password_salt text,
        permissions_json text DEFAULT '[]', is_active boolean DEFAULT true,
        failed_login_count int DEFAULT 0, locked_until timestamptz, last_login_at timestamptz,
        must_change_password boolean DEFAULT false, display_name text, default_branch_id bigint);
      CREATE TABLE settings (tenant_id text NOT NULL, key text NOT NULL, value text, PRIMARY KEY (tenant_id, key));
      CREATE TABLE reordering_rules (id bigserial PRIMARY KEY, tenant_id text NOT NULL, is_active boolean DEFAULT true);
      CREATE TABLE stock_transfers (id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text,
        status text NOT NULL, in_transit_alerted_at timestamptz, doc_no text, carrier_name text,
        carrier_employee_id bigint, from_location_id bigint, to_location_id bigint, created_by bigint,
        created_at timestamptz DEFAULT now(), updated_at timestamptz);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text NOT NULL, name text);
      CREATE TABLE maritime_rfqs (id bigserial PRIMARY KEY, tenant_id text NOT NULL, status text NOT NULL,
        auto_awarded boolean DEFAULT false, public_quote_token text, rfq_number text, direction text,
        pol_code text, pol_name text, pod_code text, pod_name text, cargo_mode text, container_type text,
        container_count int, commodity_description text, cargo_nature text, cargo_ready_date text,
        target_free_days int, incoterm text, payment_term text);
      CREATE TABLE maritime_containers (id bigserial PRIMARY KEY, tenant_id text NOT NULL, job_id bigint,
        container_number text, empty_returned_at timestamptz, return_deadline timestamptz,
        demurrage_rate_per_day numeric DEFAULT 0, is_overdue boolean DEFAULT false,
        overdue_days int DEFAULT 0, demurrage_amount numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE maritime_jobs (id bigint PRIMARY KEY, tenant_id text NOT NULL, job_number text,
        customer_name text, customer_id bigint, pod_name text);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text NOT NULL, phone text);
      CREATE TABLE online_orders (id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text,
        order_number text, status text, payment_method text, payment_status text, sale_id bigint,
        stock_reserved boolean DEFAULT false, stock_reserved_at timestamptz, created_at timestamptz DEFAULT now(),
        items_json text, coupon_code text, reserved_branch_id bigint, reserved_location_id bigint,
        branch_id bigint, customer_notes text, updated_at timestamptz);
      CREATE TABLE maritime_rfq_carrier_tokens (id bigserial PRIMARY KEY, tenant_id text, rfq_id bigint, shipping_line_id bigint, token_hash text);
      CREATE TABLE shipping_lines (id bigserial PRIMARY KEY, tenant_id text NOT NULL, code text,
        name_ar text, name_en text, carrier_type text);
    `);
    await pg.query(
      `INSERT INTO tenants (id, slug, business_name) VALUES ('zs','zs','Platform'), ('t1','t1','T1'), ('t2','t2','T2')`,
    );
    await pg.query(
      `INSERT INTO users (tenant_id, account_id, username, role) VALUES ('zs','zs','zs','super_admin'), ('t1','t1','admin1','admin')`,
    );
    await pg.query(
      `INSERT INTO settings (tenant_id, key, value) VALUES
        ('t1','fixed_assets_auto_depreciate_enabled','true'),
        ('t2','fixed_assets_auto_depreciate_enabled','false'),
        ('t1','maritime_mail_config','{"autoReadInboundBids":false}')`,
    );
    await pg.query(`INSERT INTO reordering_rules (tenant_id, is_active) VALUES ('t1', true), ('t2', true)`);
    await pg.query(
      `INSERT INTO stock_transfers (tenant_id, account_id, status, doc_no, created_at) VALUES ('t1','t1','sent','TR-1', now())`,
    );
    await pg.query(
      `INSERT INTO maritime_rfqs (tenant_id, status, auto_awarded, public_quote_token, rfq_number)
       VALUES ('t1','sent',false,'tok-secret-123','RFQ-1'), ('t2','sent',false,'tok-other','RFQ-2')`,
    );
    await pg.query(`INSERT INTO shipping_lines (tenant_id, code, name_en) VALUES ('t1','MSK','Maersk')`);
    await pg.query(
      `INSERT INTO maritime_rfq_carrier_tokens (tenant_id, rfq_id, shipping_line_id, token_hash) VALUES ('t1', 1, 1, 'fb51e9a6dff0ce829fccf4fc184dc4ad8e307c3193f546e9aaa616bf0f8f7bb2')`,
    );
    await pg.query(
      `INSERT INTO online_orders (tenant_id, account_id, order_number, status, payment_status, stock_reserved, created_at)
       VALUES ('t1','t1','OO-1','pending','pending',false, now() - interval '2 days')`,
    );

    // Bootstrap: initialized check + platform integrity under assert.
    const cfg = {
      get: (key: string) =>
        ({
          PLATFORM_TENANT_ID: 'zs',
          APP_MODE: 'CLOUD_SAAS',
          ENABLE_BOOTSTRAP_ADMIN: true,
          NODE_ENV: 'test',
        })[key],
    } as never;
    await new BootstrapAdminService(assertDb, cfg).onApplicationBootstrap();

    // FixedAssets scheduler: all-tenant settings fetch wrapped.
    const depreciatedFor: string[] = [];
    const fixedAssets = new FixedAssetsSchedulerService(assertDb, {
      depreciateAllFixedAssets: async (_dto: unknown, actor: { tenantId: string }) => {
        depreciatedFor.push(actor.tenantId);
        return { results: [] };
      },
    } as never);
    await fixedAssets.checkAndRunAutoDepreciation();
    assert.ok(
      depreciatedFor.every((t) => t === 't1'),
      'depreciation only for the enabled tenant',
    );

    // Reordering scheduler: distinct-tenant fetch wrapped, per-tenant bound.
    const reorderedFor: string[] = [];
    const reordering = new ReorderingSchedulerService(assertDb, {
      runEvaluation: async (_dto: unknown, actor: { tenantId: string }) => {
        reorderedFor.push(actor.tenantId);
        return { generatedOrdersCount: 0, breachedRulesCount: 0 };
      },
    } as never);
    await reordering.checkAndRunAutoReordering();
    assert.deepEqual(reorderedFor.sort(), ['t1', 't2'], 'reordering runs per tenant from the wrapped fetch');

    // In-transit aging: distinct-tenant fetch wrapped, per-tenant bound.
    const inTransit = new InTransitAgingMonitorService(assertDb, { log: async () => undefined } as never);
    assert.equal(await inTransit.scanAllTenantsForOverdueTransfers(), 0, 'fresh transfer is not overdue');

    // Maritime automation: settings + open-RFQ + demurrage fetches wrapped.
    const pipelineFor: string[] = [];
    const maritime = new MaritimeAutomationSchedulerService(
      assertDb,
      {
        parseCarrierEmailText: () => ({}),
        processAutomatedPipelineForTenant: async (actor: { tenantId: string }) => {
          pipelineFor.push(actor.tenantId);
        },
        syncDemurrageChargeForContainer: async () => undefined,
      } as never,
      { syncInboundBids: async () => undefined } as never,
      { sendRawMessage: async () => undefined } as never,
    );
    await maritime.runPeriodicBidsSync();
    assert.deepEqual(pipelineFor.sort(), ['t1', 't2'], 'maritime pipeline runs per open-RFQ tenant');
    await maritime.runPeriodicDemurrageScan();

    // Storefront reaper: all-tenant candidate fetch wrapped, per-order bound.
    const reaper = new StorefrontCustomerOrdersService({
      db: assertDb,
      getTenantBySlug: async () => ({}) as never,
      getTenantSettingsMap: async () => new Map(),
      resolveOrderCharges: async () => ({}) as never,
      normalizeOnlineOrderModifiers: () => [],
      onlineOrderModifiersTotal: () => 0,
      enforceOnlineOrderModifierContract: async () => undefined,
      claimCouponUse: async () => undefined,
      releaseCouponUse: async () => undefined,
      logger: { log: () => undefined, error: () => undefined, warn: () => undefined } as never,
    });
    const reaped = await reaper.reapExpiredReservations({ limit: 50 });
    assert.equal(reaped.scannedCount, 1, 'reaper scans the expired order across tenants under assert');

    // Public RFQ portal: pre-tenant token lookup under assert.
    const portal = new MaritimeFreightPublicPortalService({ db: assertDb });
    const publicRfq = await portal.getPublicRfqForQuote('1', 'tok-secret-123');
    assert.equal(publicRfq.rfq.rfq_number, 'RFQ-1');
    await assert.rejects(() => portal.getPublicRfqForQuote('1', 'wrong-token'), /not found|invalid/i);
  } finally {
    await assertDb.destroy();
    await compileDb.destroy();
  }

  console.log(
    'tenant-guard-assert.spec.ts OK (JOIN depth, raw table-context, dashboard/home core paths, schedulers/bootstrap under assert)',
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

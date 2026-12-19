/*
 * Axis 5 — storefront cloud slug isolation (real PGlite).
 *
 * 1. CLOUD_SAAS: the demo/default slug aliases (default, almhnds, …)
 *    must NOT resolve to the 'default' tenant or the first tenant.
 *    Unknown slug = 404, always.
 * 2. SELF_CONTAINED (desktop): the same aliases still resolve, so the
 *    local single-shop install keeps working.
 * 3. Catalog cache is tenant-keyed: after a slug is reassigned from
 *    tenant A to tenant B, the same slug serves B's catalog, never
 *    A's cached entry. Per-tenant invalidation evicts only that
 *    tenant; the other tenant's entry survives.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { StorefrontPaymentHelpersService } from '../../src/modules/storefront/storefront-payment-helpers.service';
import { StorefrontCatalogService } from '../../src/modules/storefront/services/storefront-catalog.service';

async function main(): Promise<void> {
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const anyDb = db as any;

  await pg.exec(`
    CREATE TABLE tenants (
      id text PRIMARY KEY, slug text, custom_domain text, business_name text,
      created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE settings (key text, value text, tenant_id text, account_id text);
    CREATE TABLE product_categories (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE products (
      id bigint PRIMARY KEY, tenant_id text, name text, barcode text,
      retail_price numeric, stock_qty numeric, reserved_qty numeric,
      category_id bigint, notes text, metadata text, item_type text,
      is_active boolean DEFAULT true
    );
    CREATE TABLE product_reviews (
      id bigserial PRIMARY KEY, tenant_id text, product_id bigint,
      rating numeric, is_approved boolean
    );
    CREATE TABLE product_offers (
      id bigint PRIMARY KEY, tenant_id text, product_id bigint, offer_type text,
      value numeric, start_date date, end_date date, min_qty numeric,
      is_active boolean, bogo_buy_qty numeric, bogo_get_qty numeric,
      bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text,
      days_of_week text
    );
    INSERT INTO tenants (id, slug, business_name, created_at) VALUES
      ('default', 'real-shop', 'Default Tenant', '2026-01-01'),
      ('t-b', 'b-shop', 'B Tenant', '2026-01-02');
    INSERT INTO products (id, tenant_id, name, retail_price, stock_qty, reserved_qty, item_type)
    VALUES (1, 'default', 'A Product', 10, 5, 0, 'product'),
           (2, 't-b', 'B Product', 20, 5, 0, 'product');
  `);

  const helpers = new StorefrontPaymentHelpersService({ db });
  const prevMode = process.env.APP_MODE;
  try {
    // 1) CLOUD_SAAS: demo aliases never fall back
    process.env.APP_MODE = 'CLOUD_SAAS';
    for (const alias of ['default', 'almhnds', 'slmhnds', 'elmhnds', 'almohandes', 'elmohandes', 'no-such-shop']) {
      await assert.rejects(
        () => helpers.getTenantBySlug(alias),
        (err: any) => err?.status === 404,
        `CLOUD_SAAS slug "${alias}" must 404, not fall back to another tenant`,
      );
    }
    const real = await helpers.getTenantBySlug('real-shop');
    assert.equal(real.id, 'default', 'real slug still resolves in CLOUD_SAAS');
    console.log('  1) CLOUD_SAAS demo-slug fallback disabled: OK');

    // 2) SELF_CONTAINED: aliases resolve to the local tenant
    process.env.APP_MODE = 'SELF_CONTAINED';
    const local = await helpers.getTenantBySlug('almohandes');
    assert.equal(local.id, 'default', 'SELF_CONTAINED demo alias resolves locally');
    await assert.rejects(
      () => helpers.getTenantBySlug('no-such-shop'),
      (err: any) => err?.status === 404,
      'unknown non-alias slug still 404s on desktop',
    );
    console.log('  2) SELF_CONTAINED demo-slug fallback preserved: OK');
  } finally {
    if (prevMode === undefined) delete process.env.APP_MODE;
    else process.env.APP_MODE = prevMode;
  }

  // 3) tenant-keyed catalog cache + per-tenant invalidation
  const catalog = new StorefrontCatalogService({
    db,
    getTenantBySlug: (slug: string) => helpers.getTenantBySlug(slug),
    getTenantSettingsMap: async () => new Map<string, string>(),
    resolveStorefrontStockScope: async () => ({ branchId: null, locations: [] }),
    loadStorefrontAvailability: async () => new Map<number, number>(),
  } as any);

  process.env.APP_MODE = 'CLOUD_SAAS';
  try {
    const a1 = await catalog.getStorefrontCatalog('real-shop');
    assert.ok(JSON.stringify(a1).includes('A Product'), 'tenant A catalog built');
    const b1 = await catalog.getStorefrontCatalog('b-shop');
    assert.ok(JSON.stringify(b1).includes('B Product'), 'tenant B catalog built');

    // Slug reassignment: 'real-shop' now belongs to tenant B. A
    // slug-keyed cache would keep serving A's catalog here.
    await anyDb.updateTable('tenants').set({ slug: 'a-moved' }).where('id', '=', 'default').execute();
    await anyDb.updateTable('tenants').set({ slug: 'real-shop' }).where('id', '=', 't-b').execute();
    const reassigned = await catalog.getStorefrontCatalog('real-shop');
    assert.ok(JSON.stringify(reassigned).includes('B Product'), 'reassigned slug serves new tenant, not cached A');
    assert.ok(!JSON.stringify(reassigned).includes('A Product'), 'no cross-tenant catalog leak after reassignment');

    // Per-tenant invalidation: rename B's product, invalidate only A;
    // B must still serve its cached entry. Then invalidate B and the
    // fresh name appears.
    await anyDb.updateTable('products').set({ name: 'B Product v2' }).where('id', '=', 2).execute();
    catalog.invalidateCatalogCacheForTenant('default');
    const bCached = await catalog.getStorefrontCatalog('real-shop');
    assert.ok(!JSON.stringify(bCached).includes('v2'), 'invalidating tenant A must not evict tenant B');
    catalog.invalidateCatalogCacheForTenant('t-b');
    const bFresh = await catalog.getStorefrontCatalog('real-shop');
    assert.ok(JSON.stringify(bFresh).includes('B Product v2'), 'invalidating tenant B rebuilds B catalog');
    console.log('  3) tenant-keyed catalog cache + per-tenant invalidation: OK');
  } finally {
    if (prevMode === undefined) delete process.env.APP_MODE;
    else process.env.APP_MODE = prevMode;
  }

  await db.destroy();
  console.log('storefront-cloud-slug-isolation: OK');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

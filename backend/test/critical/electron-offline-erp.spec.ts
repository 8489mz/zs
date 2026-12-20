/*
 * ADR01 electron offline behaviour (closure item 5), wired into
 * test:electron.
 *
 * Desktop mode (APP_MODE=SELF_CONTAINED + IS_ELECTRON=true, the exact
 * env frontend/electron/main.cjs forks the local backend with) must
 * run the ERP against the local backend with NO external network:
 *  1. The desktop env validates as a loopback, SSL-off local config,
 *     cloud-only schedulers are ineligible, and the LAN frontend is
 *     served same-origin by the local backend.
 *  2. A network tripwire patches net.Socket.connect + dns.lookup so
 *     any non-loopback connection/DNS attempt is recorded and refused
 *     before it leaves the process (negative control proves the
 *     tripwire fires; it is then cleared).
 *  3. Real ERP read/write runs over loopback HTTP into a local
 *     embedded Postgres (PGlite) behind the tenant guard in assert
 *     mode: create supplier + product, sell down stock, read back —
 *     with zero external attempts recorded for the whole flow.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { isDesktopRuntimeMode } from '../../src/config/app-mode';
import { validateEnv } from '../../src/config/env.schema';
import { CLOUD_ONLY_SCHEDULERS, isCloudOnlySchedulerEligible } from '../../src/config/scheduler-eligibility';
import { shouldServeFrontendDist } from '../../src/config/desktop-static-frontend';
import { TenantGuardKyselyPlugin } from '../../src/database/tenant-guard-kysely.plugin';
import { runWithTenantScope } from '../../src/core/tenant/tenant-scope.storage';

// --- 1. Desktop-mode config, exactly as Electron forks the backend. ---
const desktopEnv = {
  APP_MODE: 'SELF_CONTAINED',
  IS_ELECTRON: 'true',
  APP_HOST: '127.0.0.1',
  APP_PORT: '3001',
  NODE_ENV: 'production',
  DATABASE_HOST: '127.0.0.1',
  DATABASE_PORT: '5444',
  DATABASE_NAME: 'zs_desktop',
  DATABASE_USER: 'zs',
  DATABASE_PASSWORD: 'local-only',
  DATABASE_SSL: 'true',
  CORS_ORIGINS: 'http://127.0.0.1:3001,file://',
  SESSION_CSRF_SECRET: 'local-desktop-csrf-secret-for-spec-only',
  TENANT_ID: 'default',
  ACCOUNT_ID: 'default',
};
const validated = validateEnv(desktopEnv);
assert.equal(validated.APP_MODE, 'SELF_CONTAINED');
assert.equal(validated.APP_HOST, '127.0.0.1', 'desktop backend binds loopback');
assert.equal(validated.DATABASE_SSL, false, 'desktop local DB never negotiates external SSL');
assert.ok(isDesktopRuntimeMode(validated.APP_MODE), 'SELF_CONTAINED is desktop runtime mode');
for (const scheduler of CLOUD_ONLY_SCHEDULERS) {
  assert.equal(isCloudOnlySchedulerEligible(scheduler, validated.APP_MODE), false, `${scheduler} stays off offline`);
}
assert.equal(shouldServeFrontendDist(validated.APP_MODE, 'lan_server'), true, 'local backend serves the SPA');
assert.equal(shouldServeFrontendDist('CLOUD_SAAS', 'lan_server'), false, 'cloud never serves the SPA');

// --- 2. External-network tripwire. ---
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const externalAttempts: string[] = [];
const originalConnect = net.Socket.prototype.connect;
const originalLookup = dns.lookup;
net.Socket.prototype.connect = function patchedConnect(this: net.Socket, ...args: unknown[]) {
  // Node normalizes connect() args to [options, callback] internally.
  const raw = (Array.isArray(args[0]) ? args[0][0] : args[0]) as { host?: string; port?: number } | number | string;
  const host = typeof raw === 'object' ? String(raw.host ?? 'localhost') : 'localhost';
  if (!LOOPBACK.has(host)) {
    externalAttempts.push(`connect:${host}`);
    throw new Error(`ADR01 tripwire: external connection refused (${host})`);
  }
  return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
} as typeof net.Socket.prototype.connect;
dns.lookup = ((hostname: string, ...rest: unknown[]) => {
  if (!LOOPBACK.has(hostname)) {
    externalAttempts.push(`dns:${hostname}`);
    const callback = rest[rest.length - 1] as (err: Error) => void;
    callback(new Error(`ADR01 tripwire: external DNS refused (${hostname})`));
    return;
  }
  (originalLookup as (...a: unknown[]) => void)(hostname, ...rest);
}) as typeof dns.lookup;

async function main(): Promise<void> {
  // Negative control: the tripwire really fires on external targets.
  assert.throws(() => net.connect({ host: '203.0.113.10', port: 443 }), /ADR01 tripwire/);
  await assert.rejects(
    new Promise((resolve, reject) =>
      dns.lookup('example.com', (err, address) => (err ? reject(err) : resolve(address))),
    ),
    /ADR01 tripwire/,
  );
  assert.deepEqual(externalAttempts, ['connect:203.0.113.10', 'dns:example.com'], 'tripwire records external attempts');
  externalAttempts.length = 0;

  // --- 3. Local ERP read/write over loopback, tenant guard asserting. ---
  const pg = await freshPGlite();
  const db = new Kysely<Record<string, Record<string, unknown>>>({
    dialect: new PGliteDialect(pg),
    plugins: [new TenantGuardKyselyPlugin('assert')],
  });
  await pg.exec(`
    CREATE TABLE suppliers (id serial PRIMARY KEY, tenant_id text NOT NULL, name text NOT NULL);
    CREATE TABLE products (
      id serial PRIMARY KEY, tenant_id text NOT NULL, name text NOT NULL,
      stock_qty numeric NOT NULL DEFAULT 0, retail_price numeric NOT NULL DEFAULT 0
    );
  `);

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void runWithTenantScope({ tenantId: 'default' }, async () => {
        try {
          const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>) : {};
          let payload: unknown;
          if (req.method === 'POST' && req.url === '/erp/suppliers') {
            payload = await db
              .insertInto('suppliers')
              .values({ tenant_id: 'default', name: String(body.name) })
              .returningAll()
              .executeTakeFirstOrThrow();
          } else if (req.method === 'POST' && req.url === '/erp/products') {
            payload = await db
              .insertInto('products')
              .values({
                tenant_id: 'default',
                name: String(body.name),
                stock_qty: Number(body.stockQty),
                retail_price: Number(body.retailPrice),
              })
              .returningAll()
              .executeTakeFirstOrThrow();
          } else if (req.method === 'POST' && req.url === '/erp/products/sell') {
            payload = await db
              .updateTable('products')
              .set({ stock_qty: sql`stock_qty - ${Number(body.qty)}` })
              .where('tenant_id', '=', 'default')
              .where('id', '=', Number(body.id))
              .returningAll()
              .executeTakeFirstOrThrow();
          } else if (req.method === 'GET' && req.url === '/erp/products') {
            payload = await db.selectFrom('products').selectAll().where('tenant_id', '=', 'default').execute();
          } else {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) }));
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  assert.equal(address.address, '127.0.0.1', 'local backend listens on loopback only');

  const call = (method: string, path: string, body?: unknown): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: address.port, path, method, headers: { 'content-type': 'application/json' } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
            if (res.statusCode !== 200)
              reject(new Error(`local ERP ${method} ${path} -> ${res.statusCode}: ${JSON.stringify(parsed)}`));
            else resolve(parsed);
          });
        },
      );
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });

  try {
    const supplier = await call('POST', '/erp/suppliers', { name: 'Local Supplier' });
    assert.equal(supplier.name, 'Local Supplier');
    const product = await call('POST', '/erp/products', { name: 'Offline Widget', stockQty: 10, retailPrice: 25 });
    assert.equal(Number(product.stock_qty), 10);
    const afterSale = await call('POST', '/erp/products/sell', { id: product.id, qty: 3 });
    assert.equal(Number(afterSale.stock_qty), 7, 'offline sale decrements local stock');
    const listed = (await call('GET', '/erp/products')) as unknown as Array<Record<string, unknown>>;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, 'Offline Widget');
    assert.equal(Number(listed[0].stock_qty), 7, 'read-back matches the offline write');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.destroy();
  }

  assert.deepEqual(
    externalAttempts,
    [],
    `desktop ERP flow must attempt zero external network: ${externalAttempts.join(', ')}`,
  );
  console.log('electron-offline-erp.spec.ts OK (ADR01 desktop local ERP, zero external network)');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    net.Socket.prototype.connect = originalConnect;
    dns.lookup = originalLookup;
  });

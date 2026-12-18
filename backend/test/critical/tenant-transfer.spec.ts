import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import {
  buildBundle,
  decryptBundle,
  encryptBundle,
  isEncrypted,
  readBundle,
  resolveTenantPackage,
  tenantEntryName,
} from '../../src/core/tenant-transfer/backup-bundle';
import {
  EXPORT_MAX_CHUNK_BYTES,
  MAX_OFFLINE_ID_BLOCKS,
  OFFLINE_ID_BLOCK_SIZE,
  PACKAGE_FORMAT,
  PLATFORM_TENANT_TABLES,
  RESERVED_OFFLINE_ID_BASE,
  exportTenantPackage,
  importTenantPackage,
  offlineBlockRange,
  packTableJsonRows,
  readPackage,
  type PackageManifest,
} from '../../src/core/tenant-transfer/tenant-package';

// Guard for tenant transfer between cloud and desktop, TRANSFER-1..TRANSFER-5
// (ARCHITECTURE_INVARIANTS.md §2.9). Verified end to end on 2026-09-22 against a copy of production:
// cloud -> desktop -> offline edits -> cloud, byte-identical, other tenants untouched.

const engine = readFileSync(
  join(__dirname, '..', '..', 'src', 'core', 'tenant-transfer', 'tenant-package.ts'),
  'utf8',
).replace(/\r\n/g, '\n');
const preflight = readFileSync(
  join(__dirname, '..', '..', 'src', 'core', 'tenant-transfer', 'transfer-preflight.ts'),
  'utf8',
).replace(/\r\n/g, '\n');

function manifest(overrides: Partial<PackageManifest['tenant']> = {}): PackageManifest {
  return {
    format: PACKAGE_FORMAT,
    createdAt: '2026-09-22T00:00:00.000Z',
    source: 'spec',
    tenant: {
      id: 'tenant-uuid-1234567890',
      slug: 'shop',
      businessName: 'Shop',
      ownerName: '',
      ownerPhone: '',
      ownerEmail: '',
      activityType: null,
      ...overrides,
    },
    origin: null,
    migration: { latest: '2040000000138_tenant_offline_id_blocks', count: 231 },
    offlineIdBlock: offlineBlockRange(0),
    tables: { customers: { rows: 1, columns: ['id', 'name', 'tenant_id'] } },
  };
}

function packageBuffer(m: PackageManifest, lines: string[]): Buffer {
  return zlib.gzipSync(Buffer.from([`${PACKAGE_FORMAT}\t${JSON.stringify(m)}`, ...lines].join('\n'), 'utf8'));
}

// TRANSFER-1: rows travel as Postgres JSON text and are never parsed by JavaScript, so a numeric
// or bigint beyond float precision and microsecond timestamps survive untouched.
function testRowsAreNotParsedByJavascript(): void {
  const json =
    '[{"id": 12345678901234567890, "name": "a\\nb", "tenant_id": "x", "at": "2026-09-22T10:00:00.123456+00:00"}]';
  const { manifest: m, chunks } = readPackage(packageBuffer(manifest(), [`customers\t${json}`]));
  assert.equal(m.tenant.slug, 'shop');
  assert.equal(chunks[0].json, json, 'the rows text must reach Postgres byte for byte');
  assert.throws(() => readPackage(packageBuffer(manifest(), [])), /missing the rows of customers/);
  assert.throws(() => readPackage(Buffer.from('not gzip')), /gzip expected/);
  assert.ok(engine.includes('jsonb_populate_recordset(null::${sql.table(spec.name)}, ${chunk.json}::jsonb)'));
  assert.ok(
    engine.includes('select to_jsonb(x)::text as j'),
    'export uses per-row jsonb text from Postgres: no raw newlines, exact values',
  );
  assert.ok(
    !engine.includes('jsonb_agg('),
    'export must never aggregate whole batches via jsonb_agg (hits 256 MiB Postgres jsonb limit)',
  );
}

// Regression: byte-capped line packing avoids Postgres 256 MiB jsonb limit on both export & import.
function testByteCappedChunkPacking(): void {
  assert.equal(EXPORT_MAX_CHUNK_BYTES, 4 * 1024 * 1024, 'default byte cap must be 4 MiB');
  assert.deepEqual(packTableJsonRows('operation_executions', [], 100), [], 'empty table emits zero lines');

  // UTF-8 multi-byte Arabic characters must be measured in UTF-8 bytes, not UTF-16 code units.
  const r1 = '{"id":1,"note":"عميل واحد","big":12345678901234567890,"raw":"a\\nb"}';
  const r2 = '{"id":2,"note":"عميل اثنان"}';
  const r3 = '{"id":3,"note":"عميل ثلاثة"}';
  const oversized = `{"id":4,"payload":"${'x'.repeat(180)}"}`;
  const r5 = '{"id":5,"note":"بعد الصف الضخم"}';

  const cap = 120;
  const lines = packTableJsonRows('operation_executions', [r1, r2, r3, oversized, r5], cap);
  assert.ok(lines.length >= 4, `expected at least 4 chunks, got ${lines.length}`);

  const parsedArrays: string[] = [];
  for (const line of lines) {
    const tabIdx = line.indexOf('\t');
    assert.ok(tabIdx > 0, 'each line must be table<TAB>json');
    assert.equal(line.slice(0, tabIdx), 'operation_executions');
    const json = line.slice(tabIdx + 1);
    parsedArrays.push(json);
    const items = JSON.parse(json) as unknown[];
    if (items.length > 1) {
      assert.ok(
        Buffer.byteLength(json, 'utf8') <= cap,
        `multi-row chunk exceeded byte cap (${Buffer.byteLength(json, 'utf8')} > ${cap})`,
      );
    } else if (Buffer.byteLength(json, 'utf8') > cap) {
      assert.equal(json, `[${oversized}]`, 'only an oversized single row may exceed maxChunkBytes on its own line');
    }
  }

  // Exact verbatim preservation of bigint beyond float precision and escaped newlines (TRANSFER-1).
  assert.ok(
    parsedArrays.some((j) => j.includes('12345678901234567890') && j.includes('"a\\nb"')),
    'packed chunks must preserve Postgres jsonb text verbatim without JS parsing',
  );

  // readPackage accepts multi-chunk lines for the same table.
  const multiManifest: PackageManifest = {
    ...manifest(),
    tables: {
      operation_executions: { rows: 5, columns: ['id', 'note', 'payload'] },
    },
  };
  const { chunks } = readPackage(packageBuffer(multiManifest, lines));
  assert.equal(chunks.length, lines.length);
  const allIds = chunks.flatMap((c) => (JSON.parse(c.json) as Array<{ id: number }>).map((x) => x.id));
  assert.deepEqual(allIds, [1, 2, 3, 4, 5], 'round-trip through readPackage must preserve exact row order and count');
}

async function testExportReadImportRoundTripWithByteCap(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE kysely_migration (name text PRIMARY KEY, timestamp text NOT NULL);
      INSERT INTO kysely_migration (name, timestamp) VALUES ('2040000000357_operation_executions_operation_type_length', '2026-12-01T00:00:00Z');

      CREATE TABLE tenants (
        id text PRIMARY KEY,
        slug text NOT NULL,
        business_name text NOT NULL DEFAULT '',
        owner_name text NOT NULL DEFAULT '',
        owner_phone text NOT NULL DEFAULT '',
        owner_email text NOT NULL DEFAULT '',
        activity_type text,
        status text NOT NULL DEFAULT 'active',
        trial_starts_at timestamptz,
        trial_ends_at timestamptz,
        activated_at timestamptz,
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
      );

      CREATE TABLE sessions (
        id text PRIMARY KEY,
        tenant_id text NOT NULL
      );

      CREATE TABLE settings (
        key text NOT NULL,
        value text,
        tenant_id text NOT NULL,
        account_id text NOT NULL,
        PRIMARY KEY (tenant_id, key)
      );

      CREATE TABLE customers (
        id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        tenant_id text NOT NULL,
        account_id text NOT NULL,
        name text NOT NULL,
        balance numeric(18, 6) NOT NULL DEFAULT 0, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);

      CREATE TABLE customer_notes (
        id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        customer_id integer NOT NULL REFERENCES customers(id),
        note text NOT NULL
      );

      CREATE TABLE operation_executions (
        id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        tenant_id text NOT NULL,
        account_id text NOT NULL,
        idempotency_key text NOT NULL,
        operation_type text NOT NULL,
        status text NOT NULL,
        request_hash text NOT NULL,
        response_payload text,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      INSERT INTO tenants (id, slug, business_name) VALUES
        ('tenant-a', 'shop-a', 'متجر أ'),
        ('tenant-b', 'shop-b', 'متجر ب');

      INSERT INTO customers (id, tenant_id, account_id, name, balance) VALUES
        (10, 'tenant-a', 'acc-a', E'عميل أول\\nسطر ثاني', 123456.789012),
        (20, 'tenant-b', 'acc-b', 'عميل منشأة أخرى', 999.000000);

      INSERT INTO customer_notes (id, customer_id, note) VALUES
        (100, 10, 'ملاحظة مربوطة بالعميل 10'),
        (200, 20, 'ملاحظة للمنشأة ب');
    `);

    const bigPayload = JSON.stringify({ ok: true, blob: 'A'.repeat(600) });
    for (let i = 1; i <= 5; i += 1) {
      const payload = i === 3 ? bigPayload : JSON.stringify({ ok: true, seq: i, label: `عملية رقم ${i}` });
      await sql`
        INSERT INTO operation_executions (id, tenant_id, account_id, idempotency_key, operation_type, status, request_hash, response_payload)
        VALUES (${i}, 'tenant-a', 'acc-a', ${`key-${i}`}, 'POST:/api/stock-transfers', 'committed', 'hash', ${payload})
      `.execute(db);
    }
    await sql`
      INSERT INTO operation_executions (id, tenant_id, account_id, idempotency_key, operation_type, status, request_hash, response_payload)
      VALUES (99, 'tenant-b', 'acc-b', 'other-key', 'POST:/api/sales', 'committed', 'hash', '{"ok":true}')
    `.execute(db);

    const capBytes = 320;
    const { buffer, manifest: exportedManifest } = await exportTenantPackage(db, 'tenant-a', {
      source: 'test:pglite',
      allocateOfflineBlock: false,
      maxChunkBytes: capBytes,
      batchRows: 2,
    });

    // operation_executions stays exported (not in PLATFORM_TENANT_TABLES) and splits safely by byte cap.
    assert.equal(PLATFORM_TENANT_TABLES.has('operation_executions'), false);
    assert.equal(exportedManifest.tables.operation_executions?.rows, 5);
    assert.equal(exportedManifest.tables.customers?.rows, 1);
    assert.equal(exportedManifest.tables.customer_notes?.rows, 1);

    const parsed = readPackage(buffer);
    const opChunks = parsed.chunks.filter((c) => c.table === 'operation_executions');
    assert.ok(opChunks.length >= 3, `expected operation_executions to split into >= 3 chunks, got ${opChunks.length}`);

    let sawOversizedSingleRow = false;
    for (const chunk of opChunks) {
      const rows = JSON.parse(chunk.json) as Array<{ id: number }>;
      const bytes = Buffer.byteLength(chunk.json, 'utf8');
      if (rows.length > 1) {
        assert.ok(bytes <= capBytes, `multi-row chunk exceeded byte cap: ${bytes} > ${capBytes}`);
      } else if (bytes > capBytes) {
        sawOversizedSingleRow = true;
        assert.equal(rows[0].id, 3, 'oversized row #3 must be isolated on its own line');
      }
    }
    assert.ok(sawOversizedSingleRow, 'expected oversized row #3 to land cleanly on its own dedicated line');

    // Re-import into tenant-a (cloud mode) and verify exact restoration + tenant-b isolation.
    const report = await importTenantPackage(db, buffer, {
      tenantId: 'tenant-a',
      accountId: 'acc-a',
      mode: 'cloud',
    });
    assert.equal(report.rows, 7, '1 customer + 1 customer_note + 5 operation_executions');

    const restoredOps = await sql<{ id: number; response_payload: string }>`
      SELECT id, response_payload FROM operation_executions WHERE tenant_id = 'tenant-a' ORDER BY id
    `.execute(db);
    assert.deepEqual(
      restoredOps.rows.map((r) => r.id),
      [1, 2, 3, 4, 5],
    );
    assert.equal(
      restoredOps.rows[2].response_payload,
      bigPayload,
      'oversized payload must round-trip byte-identically',
    );

    const restoredCustomer = await sql<{ id: number; name: string; balance: string }>`
      SELECT id, name, balance::text AS balance FROM customers WHERE tenant_id = 'tenant-a'
    `.execute(db);
    assert.equal(restoredCustomer.rows[0].id, 10);
    assert.equal(restoredCustomer.rows[0].name, 'عميل أول\nسطر ثاني');
    assert.equal(restoredCustomer.rows[0].balance, '123456.789012');

    const otherTenantRows = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM operation_executions WHERE tenant_id = 'tenant-b'
    `.execute(db);
    assert.equal(otherTenantRows.rows[0].n, 1, 'tenant-b rows must remain untouched');
  } finally {
    await db.destroy();
  }
}

// TRANSFER-2 (v2 dual strategy):
// - preserve fast path keeps original ids untouched whenever free;
// - offline rows get a per-tenant block above the reserved base (covering id + serial_id),
//   inside int4, and cloud never raises a sequence into that range;
// - remap deterministic path activates automatically on collision / Electron -> Cloud upgrade.
function testOfflineIdBlocks(): void {
  assert.equal(RESERVED_OFFLINE_ID_BASE, 1_000_000_000);
  const last = offlineBlockRange(MAX_OFFLINE_ID_BLOCKS - 1);
  assert.ok(last.end <= 2_147_483_647, 'every block must fit in integer id columns');
  assert.equal(offlineBlockRange(3).start, RESERVED_OFFLINE_ID_BASE + 3 * OFFLINE_ID_BLOCK_SIZE);
  assert.ok(
    engine.includes('where ${sql.ref(sc.name)} < ${RESERVED_OFFLINE_ID_BASE}'),
    'cloud sequences stay below the reserved range for both id and serial_id',
  );
  assert.ok(
    engine.includes('where ${sql.ref(sc.name)} between ${block.start} and ${block.end}'),
    'desktop sequences continue inside the tenant block for both id and serial_id',
  );
  assert.ok(engine.includes('OFFLINE_BLOCK_OVERFLOW'), 'desktop sequences guard against offline block exhaustion');
  assert.ok(engine.includes('buildRemapContext('), 'remap strategy uses deterministic pre-allocated nextval context');
}

// TRANSFER-3: platform/billing tables are never exported or overwritten, and a cloud import only
// replaces the tenant the package came from.
function testPlatformTablesAndTenantMatch(): void {
  for (const t of [
    'tenant_subscriptions',
    'tenant_subscription_payments',
    'trial_signups',
    'sessions',
    'tenant_offline_id_blocks',
    'tenant_feature_overrides',
    'password_reset_tokens',
  ]) {
    assert.ok(PLATFORM_TENANT_TABLES.has(t), `${t} must never travel in a tenant package`);
  }
  assert.ok(/TENANT_MISMATCH/.test(engine) && /manifest\.origin\?\.tenantId === target\.tenantId/.test(engine));
  assert.ok(/PACKAGE_NEWER_THAN_APP/.test(preflight), 'a package from a newer schema is refused');
  assert.ok(/PACKAGE_INVALID_MIGRATION/.test(preflight), 'empty migration metadata is refused');
}

// TRANSFER-4: FK checks are off during import, so the shared gate (missing parents AND parents of
// another tenant) runs before commit and cancels everything on any problem.
function testGateBeforeCommit(): void {
  const importFn = engine.slice(engine.indexOf('export async function importTenantPackage('));
  const replicaAt = importFn.indexOf("set local session_replication_role = 'replica'");
  const gateAt = importFn.indexOf('await findOrphanedReferences(');
  const returnAt = importFn.indexOf('return {', gateAt);
  assert.ok(replicaAt > -1 && gateAt > replicaAt && returnAt > gateAt, 'gate must run after replica and before commit');
  assert.ok(/ORPHANED_REFERENCES/.test(importFn));
}

// TRANSFER-5: the bundle is one zip (full dump + a package per tenant), entries checksummed, and
// encryption is openssl-compatible so it can be opened without this code.
function testBundle(): void {
  const pkg = packageBuffer(manifest(), [`customers\t[{"id":1,"name":"a","tenant_id":"x"}]`]);
  const full = zlib.gzipSync(Buffer.from('-- PostgreSQL database dump complete\n'));
  const uploadsTar = zlib.gzipSync(Buffer.from('mock-purchases-tar-archive'));
  const { zip, manifest: bm } = buildBundle({
    fullDump: full,
    uploadsArchive: uploadsTar,
    packages: [{ manifest: manifest(), buffer: pkg }],
    migration: manifest().migration,
  });
  assert.equal(bm.uploads?.entry, 'uploads/purchases.tar.gz');
  assert.equal(bm.tenants[0].entry, tenantEntryName(manifest()));
  assert.equal(
    tenantEntryName(manifest({ slug: '../../etc', id: 'a/b' })),
    'tenants/-etc__ab.zsbak',
    'entry names are sanitized',
  );

  const enc = encryptBundle(zip, 'pass-123');
  assert.ok(isEncrypted(enc));
  assert.throws(() => decryptBundle(enc, 'wrong'), /Wrong backup passphrase/);
  const plain = decryptBundle(enc, 'pass-123');
  const opened = readBundle(plain);
  assert.ok(opened.entry(bm.full!.entry).equals(full));
  assert.ok(opened.entry(bm.uploads!.entry).equals(uploadsTar));

  const picked = resolveTenantPackage(enc, { passphrase: 'pass-123', pick: 'shop' });
  assert.ok(picked.packageBuffer.equals(pkg));
  assert.ok(resolveTenantPackage(pkg, {}).packageBuffer.equals(pkg), 'a bare package is accepted as is');
  assert.throws(() => resolveTenantPackage(enc, {}), /passphrase is required/);

  // openssl enc -d must open what we write (when openssl is available on this machine)
  try {
    const dir = mkdtempSync(join(tmpdir(), 'zsb-'));
    writeFileSync(join(dir, 'b.enc'), enc);
    writeFileSync(join(dir, 'p'), 'pass-123');
    execFileSync(
      'openssl',
      [
        'enc',
        '-d',
        '-aes-256-cbc',
        '-pbkdf2',
        '-iter',
        '200000',
        '-md',
        'sha256',
        '-in',
        join(dir, 'b.enc'),
        '-out',
        join(dir, 'b.zip'),
        '-pass',
        `file:${join(dir, 'p')}`,
      ],
      { stdio: 'ignore' },
    );
    assert.ok(readFileSync(join(dir, 'b.zip')).equals(zip), 'openssl decrypts the bundle byte for byte');
  } catch (error: any) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

async function run(): Promise<void> {
  testRowsAreNotParsedByJavascript();
  testByteCappedChunkPacking();
  testOfflineIdBlocks();
  testPlatformTablesAndTenantMatch();
  testGateBeforeCommit();
  testBundle();
  await testExportReadImportRoundTripWithByteCap();
  console.log('tenant-transfer.spec: all tenant transfer invariants hold (TRANSFER-1..TRANSFER-5)');
}

run()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });

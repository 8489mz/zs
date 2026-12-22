/*
Prompt 2 [SA3,SA7,SA8,SA5,C21,C18,C19+archive lock,6-1,SA9,C20]:
uploads/logs tenant-folder isolation, protected setting keys,
package decompression caps, streaming ZIP writer, soft-reference
foreign gate, and source pins for credential/sequence/streaming
wiring in restore + transfer.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import AdmZip from 'adm-zip';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { isBlockedSettingWriteKey } from '../../src/core/tenant-transfer/protected-setting-keys';
import {
  PACKAGE_FORMAT,
  readPackage,
  streamPackage,
  validateManifest,
} from '../../src/core/tenant-transfer/transfer-package-codec';
import { findForeignSoftReferences } from '../../src/core/tenant-transfer/transfer-soft-ref-gate';
import { listBackupFilePaths, restoreBackupFiles } from '../../src/modules/settings/services/settings-backup-desktop';
import { tenantUploadFolder } from '../../src/core/uploads/tenant-purchase-files';
import { writeZipFile } from '../../src/modules/settings/services/settings-backup-stream';

const read = (relative: string) => readFileSync(join(__dirname, '..', '..', 'src', relative), 'utf8');

async function main(): Promise<void> {
  // Protected keys: archive retention + activation license.
  for (const key of [
    'tenantArchiveRetention',
    'archiveRetention',
    'archived_at',
    'activation.license',
    'activation_license',
  ]) {
    assert.equal(isBlockedSettingWriteKey(key), true, key);
  }
  assert.equal(isBlockedSettingWriteKey('storeName'), false);

  // Package caps: oversized manifest line and declared rows refuse.
  const bigManifest = JSON.stringify({ pad: 'x'.repeat(5 * 1024 * 1024) });
  const bomb = zlib.gzipSync(`${PACKAGE_FORMAT}\t${bigManifest}\n`);
  await assert.rejects(() => streamPackage(bomb, {}), /PACKAGE_TOO_LARGE|exceeds the safety cap/);
  assert.throws(() => readPackage(bomb), /PACKAGE_TOO_LARGE|exceeds the safety cap/);
  assert.throws(
    () =>
      validateManifest(
        PACKAGE_FORMAT,
        JSON.stringify({
          format: PACKAGE_FORMAT,
          version: 1,
          tenantId: 't',
          tables: { users: { rows: 20_000_001, columns: ['id'], sha256: 'x' } },
        }),
      ),
    /PACKAGE_TOO_LARGE|too many rows/,
  );

  // Uploads/logs isolation on a temp data dir.
  const root = mkdtempSync(join(tmpdir(), 'zs-p2-'));
  process.env.Z_DATA_DIR = root;
  process.env.ZS_LOGS_DIR = join(root, 'logs');
  mkdirSync(join(root, 'uploads', 'tenant-a'), { recursive: true });
  mkdirSync(join(root, 'uploads', 'tenant-b'), { recursive: true });
  mkdirSync(join(root, 'uploads', 'purchases'), { recursive: true });
  mkdirSync(join(root, 'logs', 'tenant-a'), { recursive: true });
  mkdirSync(join(root, 'logs', 'tenant-b'), { recursive: true });
  writeFileSync(join(root, 'uploads', 'tenant-a', 'mine.txt'), 'a');
  writeFileSync(join(root, 'uploads', 'tenant-b', 'theirs.txt'), 'b');
  writeFileSync(join(root, 'uploads', 'purchases', 'ref.pdf'), 'ref');
  writeFileSync(join(root, 'uploads', 'purchases', 'unref.pdf'), 'unref');
  writeFileSync(join(root, 'logs', 'tenant-a', 'app.log'), 'a');
  writeFileSync(join(root, 'logs', 'tenant-b', 'app.log'), 'b');
  writeFileSync(join(root, 'logs', 'global.log'), 'g');
  const listed = await listBackupFilePaths('tenant-a', new Set(['ref.pdf']), false);
  const names = listed.map((e) => e.name).sort();
  // Closure SA3: only referenced purchase files are exported, under
  // the tenant purchases folder; no general tenant files, no logs.
  assert.deepEqual(names, [`uploads/${tenantUploadFolder('tenant-a')}/purchases/ref.pdf`]);
  // Any entry outside the tenant purchases dir, unreferenced, or a
  // diagnostics entry refuses the whole restore before any write.
  for (const bad of [
    { name: 'uploads/tenant-b/evil.txt', data: Buffer.from('x') },
    { name: 'uploads/purchases/unref.pdf', data: Buffer.from('x') },
    { name: 'diagnostics/tenant-a/app.log', data: Buffer.from('x') },
    { name: `uploads/${tenantUploadFolder('tenant-a')}/purchases/nested/ref.pdf`, data: Buffer.from('x') },
  ]) {
    await assert.rejects(
      () =>
        restoreBackupFiles(
          [{ name: 'uploads/purchases/ref.pdf', data: Buffer.from('x') }, bad],
          'tenant-a',
          new Set(['ref.pdf']),
        ),
      /BACKUP_UNSAFE_ENTRY_PATH/,
    );
  }
  assert.equal(existsSync(join(root, 'uploads', 'tenant-b', 'evil.txt')), false);
  // Legacy shared entry for a referenced file maps into the tenant dir.
  const restored = await restoreBackupFiles(
    [{ name: 'uploads/purchases/ref.pdf', data: Buffer.from('x') }],
    'tenant-a',
    new Set(['ref.pdf']),
  );
  assert.equal(restored, 1);
  assert.equal(existsSync(join(root, 'uploads', tenantUploadFolder('tenant-a'), 'purchases', 'ref.pdf')), true);

  // Streaming ZIP writer round-trips through AdmZip (restore reader).
  const zipPath = join(root, 'out.zip');
  const dbJsonPath = join(root, 'database.json');
  writeFileSync(dbJsonPath, JSON.stringify({ meta: {}, tables: {} }));
  await writeZipFile(zipPath, [
    { name: 'database.json', filePath: dbJsonPath },
    { name: 'backup-manifest.json', data: Buffer.from('{}') },
  ]);
  const zip = new AdmZip(zipPath);
  assert.deepEqual(
    zip
      .getEntries()
      .map((e) => e.entryName)
      .sort(),
    ['backup-manifest.json', 'database.json'],
  );

  // Soft-reference gate: actor column pointing at another tenant's user.
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, created_by bigint);
      INSERT INTO users VALUES (1, 'tenant-a'), (2, 'tenant-b');
      INSERT INTO sales VALUES (10, 'tenant-a', 1), (11, 'tenant-a', 2), (12, 'tenant-a', 999);
    `);
    const col = (name: string, isNumeric = false) => ({ name, isNumeric }) as any;
    const specs = new Map<string, any>([
      ['users', { name: 'users', kind: 'tenant', columns: [col('id', true), col('tenant_id')] }],
      [
        'sales',
        {
          name: 'sales',
          kind: 'tenant',
          columns: [col('id', true), col('tenant_id'), col('created_by', true)],
        },
      ],
    ]);
    const problems = await findForeignSoftReferences(db, specs, 'tenant-a', new Set(['sales']));
    assert.equal(problems.length, 1, problems.join('|'));
    assert.match(problems[0], /sales\.created_by/);
  } finally {
    await db.destroy();
  }

  // Wiring pins: credential boundary, sequence bound, streaming export,
  // unsigned legacy activation closed, settings-save activation block.
  const backup = read('modules/settings/services/settings-backup.service.ts');
  assert.match(backup, /platformAuthority/);
  assert.match(backup, /preservedCredentialTables/);
  assert.match(backup, /SEQUENCE_POISON_BOUND/);
  assert.match(backup, /exportBackupToFile/);
  const backupParse = read('modules/settings/services/settings-backup-parse.ts');
  assert.match(backupParse, /BACKUP_MAX_TOTAL_UNCOMPRESSED/);
  assert.match(backup, /findForeignSoftReferences/);
  const pkg = read('core/tenant-transfer/tenant-package.ts');
  assert.match(pkg, /allowCredentialImport/);
  assert.match(pkg, /SEQUENCE_POISON/);
  assert.match(pkg, /findForeignSoftReferences/);
  const activation = read('modules/activation/activation.service.ts');
  assert.match(activation, /Unsigned legacy|unsigned legacy/i);
  const settingsSave = read('modules/settings/settings/settings-save.ts');
  assert.match(settingsSave, /ACTIVATION_SETTING_FORBIDDEN/);
  const controller = read('modules/settings/controllers/settings-backup.controller.ts');
  assert.match(controller, /exportBackupToFile/);
  assert.match(controller, /createReadStream/);

  console.log('prompt2 backup/transfer isolation checks passed');
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});

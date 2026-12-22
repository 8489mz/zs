/*
Prompt 2 [SA4]: offline releases are registry-only with a SHA-256
pin. Free patchUrl, unapproved channel URLs and missing/invalid
SHA refuse at create/promote/apply; the pending payload carries the
registry URL + expectedSha256; PowerShell scripts verify the pin on
the approved channel before extracting.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import {
  assertRegistryRelease,
  isApprovedPatchUrl,
  isValidReleaseSha256,
} from '../../src/modules/settings/services/offline-releases/offline-releases-channel';
import { OfflineReleasesAdmin } from '../../src/modules/settings/services/offline-releases/offline-releases-admin';
import { OfflineReleasesApply } from '../../src/modules/settings/services/offline-releases/offline-releases-apply';

const SHA = 'a'.repeat(64);
const APPROVED = 'https://github.com/8489mx/zsupdates/releases/download/v9.9.9/Z-ERP-Patch-v9.9.9.zip';

async function main(): Promise<void> {
  assert.equal(isApprovedPatchUrl(APPROVED), true);
  assert.equal(isApprovedPatchUrl('https://github.com/8489mx/zs/releases/download/v1/x.zip'), false);
  assert.equal(isApprovedPatchUrl('https://evil.example/x.zip'), false);
  assert.equal(isValidReleaseSha256(SHA), true);
  assert.equal(isValidReleaseSha256('xyz'), false);
  assert.throws(() => assertRegistryRelease(null), /not in the offline releases registry/);
  assert.throws(() => assertRegistryRelease({ patch_url: APPROVED, sha256: null }), /SHA-256/);

  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE offline_releases (
        id serial PRIMARY KEY, version text, changelog text, patch_url text,
        sha256 text, is_active boolean DEFAULT false, passcode text,
        requires_passcode boolean DEFAULT true, promoted_by text,
        promoted_at timestamptz, created_at timestamptz DEFAULT now());
    `);
    const admin = new OfflineReleasesAdmin(db as never);
    const auth = { username: 'root', role: 'super_admin' } as never;
    await assert.rejects(
      () => admin.createRelease(auth, { version: '9.9.9', patchUrl: 'https://evil.example/x.zip', sha256: SHA }),
      /approved update channel/,
    );
    await assert.rejects(() => admin.createRelease(auth, { version: '9.9.9', patchUrl: APPROVED }), /sha256/);
    const created = await admin.createRelease(auth, {
      version: '9.9.9',
      patchUrl: APPROVED,
      sha256: SHA,
      requiresPasscode: false,
    });
    assert.equal(created.ok, true);
    const promoted = await admin.promoteRelease(auth, created.release.id);
    assert.equal(promoted.ok, true);

    // Legacy row without SHA cannot promote or apply.
    await db
      .insertInto('offline_releases')
      .values({ version: '9.9.8', changelog: '', patch_url: APPROVED, sha256: null, requires_passcode: false })
      .execute();
    const legacy = await db
      .selectFrom('offline_releases')
      .selectAll()
      .where('version', '=', '9.9.8')
      .executeTakeFirstOrThrow();
    await assert.rejects(() => admin.promoteRelease(auth, legacy.id), /SHA-256/);

    process.env.APP_MODE = 'LOCAL_PILOT';
    const apply = new OfflineReleasesApply(db as never);
    await assert.rejects(() => apply.applyLocalUpdate({ version: '9.9.8', patchUrl: APPROVED }), /SHA-256/);
    await assert.rejects(
      () => apply.applyLocalUpdate({ version: '9.9.9', patchUrl: 'https://evil.example/x.zip' }),
      /does not match the releases registry/,
    );
    await assert.rejects(
      () => apply.applyLocalUpdate({ version: '1.2.3', patchUrl: APPROVED }),
      /not in the offline releases registry/,
    );
  } finally {
    await db.destroy();
  }

  // PowerShell: approved channel + hash verify before extract, no old repo.
  for (const script of ['ApplyAndRestart.ps1', 'Apply-Update.ps1']) {
    const text = readFileSync(
      join(__dirname, '..', '..', '..', 'portable', 'tools', 'launcher', 'scripts', script),
      'utf8',
    );
    assert.match(text, /8489mx\/zsupdates/, script);
    assert.doesNotMatch(text, /8489mx\/zs\//, script);
    assert.match(text, /Get-FileHash/, script);
    assert.match(text, /expectedSha256/, script);
  }

  console.log('prompt2 offline releases registry checks passed');
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});

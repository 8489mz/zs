/* Offline update passcodes must be per-release strong Base32 random secrets
 * verified via salted scrypt-v1 hashes in public manifests, never derived from
 * public repo contents and never leaked back to callers or manifest-latest.json.
 *
 * Covers:
 *  1. 16-char unambiguous Base32 generator (zero 0/O/1/I) in service & build script
 *  2. Public manifest carries passcodeHash + passcodeSalt + passcodeAlgo ('scrypt-v1')
 *     and STRICTLY ZERO plaintext passcode
 *  3. Online OTA apply succeeds with normalized customer input via scrypt passcodeHash
 *     even when local offline_releases.passcode is NULL (deadlock fixed)
 *  4. Wrong or missing passcode is rejected without echoing any expected code
 *  5. Free/hotfix release (requires_passcode = false) applies without any passcode
 *  6. Anti-mismatch guard in setReleasePasscode: accepts original matching code
 *     for GitHub-published releases, refuses silent mismatching edits
 *  7. Legacy stored plaintext rows remain backward compatible
 *  8. publish-ota-update.cjs syncReleaseToSaasAdmin registers release + passcode on SaaS
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { translateErrorMessageFromCode } from '../../src/common/errors/error-translations';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import {
  OfflineReleasesService,
  PASSCODE_ALGO_SCRYPT_V1,
  generateReleasePasscode,
  hashReleasePasscode,
  verifyReleasePasscode,
} from '../../src/modules/settings/services/offline-releases.service';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const buildPatchScript = require('../../../scripts/build-update-patch.cjs') as {
  generateRandomReleasePasscode: (ver: string) => string;
  hashReleasePasscode: (
    raw: string,
    salt?: string,
  ) => { passcodeHash: string; passcodeSalt: string; passcodeAlgo: string };
  verifyReleasePasscodeHash: (provided: string, hash: string, salt: string, algo?: string) => boolean;
  buildPublicReleaseManifest: (args: Record<string, unknown>) => Record<string, unknown>;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const publishScript = require('../../../scripts/publish-ota-update.cjs') as {
  syncReleaseToSaasAdmin: (
    record: Record<string, unknown>,
    env: Record<string, string | undefined>,
  ) => Promise<{ synced: boolean; skipped: boolean; releaseId?: number | null; created?: boolean; promoted?: boolean }>;
};

const BASE32_SEGMENT_REGEX =
  /^ZS-[0-9A-Z]+-([ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4})-([ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4})-([ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4})-([ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4})$/;

async function main() {
  process.env.APP_MODE = 'SELF_CONTAINED';
  process.env.PORTABLE_MODE = 'true';
  process.env.NODE_ENV = 'test';
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-passcode-'));
  process.env.ELECTRON_EXE_PATH = path.join(tmpRoot, 'electron.exe');

  const launcherScripts = path.join(tmpRoot, 'tools', 'launcher', 'scripts');
  fs.mkdirSync(launcherScripts, { recursive: true });
  fs.writeFileSync(path.join(launcherScripts, 'ApplyAndRestart.ps1'), '');
  if (process.platform !== 'win32') {
    const stubBin = path.join(tmpRoot, 'stub-bin');
    fs.mkdirSync(stubBin, { recursive: true });
    fs.writeFileSync(path.join(stubBin, 'powershell.exe'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    process.env.PATH = `${stubBin}${path.delimiter}${process.env.PATH ?? ''}`;
  }

  const exitOrig = process.exit;
  (process as any).exit = () => undefined;

  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const service = new OfflineReleasesService(db as any);
  const auth = { tenantId: 'zs', accountId: 'zs', role: 'super_admin', userId: 1, permissions: [] } as any;

  try {
    await pg.exec(`
      CREATE TABLE offline_releases (
        id SERIAL PRIMARY KEY,
        version TEXT NOT NULL,
        changelog TEXT NOT NULL DEFAULT '',
        patch_url TEXT NOT NULL DEFAULT '',
        sha256 TEXT,
        is_active BOOLEAN NOT NULL DEFAULT false,
        passcode TEXT,
        passcode_hash TEXT,
        passcode_salt TEXT,
        passcode_algo TEXT,
        requires_passcode BOOLEAN NOT NULL DEFAULT true,
        promoted_by TEXT,
        promoted_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // 1. Strong 16-char unambiguous Base32 generator (no 0/O/1/I in random blocks) in BOTH backend & build script.
    const first = generateReleasePasscode('1.1.43');
    const second = generateReleasePasscode('1.1.43');
    const scriptCode = buildPatchScript.generateRandomReleasePasscode('1.1.43');
    assert.match(first, BASE32_SEGMENT_REGEX, `unexpected passcode format: ${first}`);
    assert.match(scriptCode, BASE32_SEGMENT_REGEX, `unexpected script passcode format: ${scriptCode}`);
    assert.notEqual(first, second, 'same version must not yield identical passcodes');
    const randomPart = first.split('-').slice(2).join('');
    assert.equal(randomPart.length, 16, 'passcode must carry 16 random Base32 chars');
    assert.doesNotMatch(randomPart, /[0O1I]/, 'random Base32 segment must exclude visually ambiguous 0/O/1/I');

    // 1b. Cross-parity between build-update-patch.cjs scryptSync and backend verifyReleasePasscode.
    const scriptHashBundle = buildPatchScript.hashReleasePasscode(scriptCode);
    assert.equal(scriptHashBundle.passcodeAlgo, PASSCODE_ALGO_SCRYPT_V1);
    assert.match(scriptHashBundle.passcodeHash, /^[a-f0-9]{64}$/);
    assert.match(scriptHashBundle.passcodeSalt, /^[a-f0-9]{32}$/);
    const parityCheck = verifyReleasePasscode(`  ${scriptCode.toLowerCase().replace(/-/g, ' ')}  `, {
      passcode: null,
      passcodeHash: scriptHashBundle.passcodeHash,
      passcodeSalt: scriptHashBundle.passcodeSalt,
      passcodeAlgo: scriptHashBundle.passcodeAlgo,
      requiresPasscode: true,
    });
    assert.equal(parityCheck.ok, true, 'backend must verify scrypt-v1 hash built by build-update-patch.cjs');
    assert.equal(parityCheck.mode, 'scrypt_hash');
    assert.equal(
      buildPatchScript.verifyReleasePasscodeHash(
        scriptCode.replace(/-/g, ''),
        scriptHashBundle.passcodeHash,
        scriptHashBundle.passcodeSalt,
      ),
      true,
    );

    // 1c. Public manifest builder NEVER leaks plaintext passcode.
    const publicManifest = buildPatchScript.buildPublicReleaseManifest({
      version: '1.1.43',
      generatedAt: new Date().toISOString(),
      requiresPasscode: true,
      passcodeHashBundle: scriptHashBundle,
      requiresFullInstaller: false,
      changelog: 'test',
      patchUrl: 'https://github.com/8489mz/zsupdates/releases/download/v1.1.43/Z-ERP-Patch-v1.1.43.zip',
      sha256: 'c'.repeat(64),
      sizeBytes: 1024,
      filesCount: 3,
    });
    assert.equal('passcode' in publicManifest, false, 'manifest-latest.json must never include plaintext passcode');
    assert.ok(!JSON.stringify(publicManifest).includes(scriptCode), 'manifest JSON must never leak plaintext passcode');
    assert.equal(publicManifest.passcodeHash, scriptHashBundle.passcodeHash);
    assert.equal(publicManifest.passcodeSalt, scriptHashBundle.passcodeSalt);
    assert.equal(publicManifest.passcodeAlgo, PASSCODE_ALGO_SCRYPT_V1);

    // 2. No code is handed out for a version that was never provisioned.
    const unknown = await service.getReleasePasscodeByVersion(auth, '9.9.8');
    assert.equal(unknown.passcode, null, 'unprovisioned version must not receive a passcode');
    assert.equal(unknown.requiresPasscode, true);

    // 3. The published code for an unprovisioned version must NOT verify.
    const publishedManifest = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), '../releases/manifest-1.1.15.json'), 'utf8'),
    ) as { version: string; passcode: string };
    assert.equal(publishedManifest.version, '1.1.15');
    try {
      await service.simulateUpdate({ targetVersion: '1.1.15', passcode: publishedManifest.passcode });
      assert.fail('published code for an unprovisioned version must be rejected');
    } catch (e: any) {
      assert.ok(/no code provisioned|لم يتم تخصيص/i.test(e.message), `expected fail-closed error, got: ${e.message}`);
    }

    // 3b. Same fail-closed rule when a row exists with neither passcode nor passcode_hash.
    await db
      .insertInto('offline_releases')
      .values({
        version: '1.1.15',
        changelog: '',
        patch_url: '',
        is_active: false,
        passcode: null,
        passcode_hash: null,
        passcode_salt: null,
        passcode_algo: null,
        requires_passcode: true,
        promoted_by: null,
        promoted_at: null,
        created_at: new Date().toISOString(),
      } as any)
      .execute();
    try {
      await service.simulateUpdate({ targetVersion: '1.1.15', passcode: publishedManifest.passcode });
      assert.fail('published code must be rejected when row holds neither passcode nor hash');
    } catch (e: any) {
      assert.ok(/no code provisioned|لم يتم تخصيص/i.test(e.message), `expected fail-closed error, got: ${e.message}`);
    }

    // 4. Online OTA update via scrypt-v1 passcode_hash when local release.passcode IS NULL (deadlock fixed!).
    const otaCode = generateReleasePasscode('2.0.1');
    const otaHash = hashReleasePasscode(otaCode);
    const otaUrl = 'https://github.com/8489mz/zsupdates/releases/download/v2.0.1/Z-ERP-Patch-v2.0.1.zip';
    await db
      .insertInto('offline_releases')
      .values({
        version: '2.0.1',
        changelog: 'OTA hashed release',
        patch_url: otaUrl,
        sha256: 'd'.repeat(64),
        is_active: true,
        passcode: null, // Explicitly NULL on customer machine (synced from public GitHub manifest)
        passcode_hash: otaHash.passcodeHash,
        passcode_salt: otaHash.passcodeSalt,
        passcode_algo: otaHash.passcodeAlgo,
        requires_passcode: true,
        promoted_by: 'GitHub Cloud',
        promoted_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      } as any)
      .execute();

    // 4a. Wrong code rejected on OTA hashed row without leaking anything.
    try {
      await service.applyLocalUpdate({ version: '2.0.1', patchUrl: otaUrl, passcode: 'ZS-201-WRONG-CODE-HERE-XXXX' });
      assert.fail('wrong passcode must be rejected against scrypt passcode_hash');
    } catch (e: any) {
      const msg = JSON.stringify(e.getResponse ? e.getResponse() : e.message);
      assert.ok(!msg.includes(otaCode), 'error must never echo the expected passcode');
      assert.ok(msg.includes('UPDATE_PASSCODE_INVALID') || msg.includes('غير صحيح'));
    }

    // 4b. Correct code (with mixed case + spaces instead of hyphens) succeeds even though release.passcode is NULL!
    const messyCustomerInput = `  ${otaCode.toLowerCase().replace(/-/g, '  ')}  `;
    const appliedHashed = await service.applyLocalUpdate({
      version: '2.0.1',
      patchUrl: otaUrl,
      changelog: '',
      passcode: messyCustomerInput,
    });
    assert.equal(appliedHashed.ok, true, 'OTA apply must succeed via passcode_hash when local passcode is NULL');
    assert.equal(appliedHashed.version, '2.0.1');

    // 5. Free / urgent hotfix update (requires_passcode = false) succeeds with empty passcode.
    const freeUrl = 'https://github.com/8489mz/zsupdates/releases/download/v2.0.2/Z-ERP-Patch-v2.0.2.zip';
    await db
      .insertInto('offline_releases')
      .values({
        version: '2.0.2',
        changelog: 'Urgent free hotfix',
        patch_url: freeUrl,
        sha256: 'e'.repeat(64),
        is_active: false,
        passcode: null,
        passcode_hash: null,
        passcode_salt: null,
        passcode_algo: null,
        requires_passcode: false,
        promoted_by: 'GitHub Cloud',
        promoted_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      } as any)
      .execute();
    const appliedFree = await service.applyLocalUpdate({
      version: '2.0.2',
      patchUrl: freeUrl,
      passcode: '',
    });
    assert.equal(appliedFree.ok, true, 'requires_passcode=false hotfix must apply without any passcode');
    assert.equal(appliedFree.version, '2.0.2');

    // 6. Anti-mismatch guard in setReleasePasscode for GitHub-published releases.
    const otaRow = await db
      .selectFrom('offline_releases')
      .select(['id'])
      .where('version', '=', '2.0.1')
      .executeTakeFirstOrThrow();

    // 6a. Refuses a DIFFERENT passcode silently so Oracle cannot diverge from GitHub's manifest hash.
    try {
      await service.setReleasePasscode(auth, Number(otaRow.id), 'ZS-201-DIFF-CODE-MISM-ATCH');
      assert.fail('must refuse silent mismatching passcode edit on GitHub-published release');
    } catch (e: any) {
      assert.match(e.message, /GitHub|تطابق/);
    }

    // 6b. Accepts the ORIGINAL matching passcode and keeps the exact published hash/salt intact.
    const matchedRes = await service.setReleasePasscode(auth, Number(otaRow.id), otaCode);
    assert.equal(matchedRes.ok, true);
    assert.equal((matchedRes as any).matchedPublishedHash, true);
    assert.equal(matchedRes.passcodeHash, otaHash.passcodeHash);
    assert.equal(matchedRes.passcodeSalt, otaHash.passcodeSalt);

    // 7. Legacy plaintext stored row continues verifying cleanly (prospective compatibility).
    const storedCode = 'ZS-UPD-9999-AAAA-BBBB';
    await db
      .insertInto('offline_releases')
      .values({
        version: '9.9.9',
        changelog: '',
        patch_url: 'https://github.com/8489mz/zsupdates/releases/download/v9.9.9/Z-ERP-Patch-v9.9.9.zip',
        sha256: 'a'.repeat(64),
        is_active: false,
        passcode: storedCode,
        passcode_hash: null,
        passcode_salt: null,
        passcode_algo: null,
        requires_passcode: true,
        promoted_by: null,
        promoted_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      } as any)
      .execute();
    const okLegacy = await service.simulateUpdate({ targetVersion: '9.9.9', passcode: storedCode });
    assert.equal(okLegacy.ok, true);
    assert.equal(okLegacy.passcodeVerified, true);
    assert.ok(!('generatedPasscode' in okLegacy));
    const appliedLegacy = await service.applyLocalUpdate({
      version: '9.9.9',
      patchUrl: 'https://github.com/8489mz/zsupdates/releases/download/v9.9.9/Z-ERP-Patch-v9.9.9.zip',
      changelog: '',
      passcode: storedCode,
    });
    assert.equal(appliedLegacy.ok, true);

    // 8. Admin provisioning on a local/draft row computes & stores scrypt-v1 hash alongside passcode.
    const draftRow = await db
      .selectFrom('offline_releases')
      .select(['id'])
      .where('version', '=', '1.1.15')
      .executeTakeFirstOrThrow();
    const provisioned = await service.setReleasePasscode(auth, Number(draftRow.id), 'ZS-1115-ABCD-EFGH-JKLM-NPQR');
    assert.equal(provisioned.ok, true);
    assert.match(provisioned.passcodeHash || '', /^[a-f0-9]{64}$/);
    const after = await service.simulateUpdate({ targetVersion: '1.1.15', passcode: 'ZS-1115-ABCD-EFGH-JKLM-NPQR' });
    assert.equal(after.ok, true);
    assert.equal(after.passcodeVerified, true);

    // 9. publish-ota-update.cjs syncReleaseToSaasAdmin pushes release + passcode + hash to Oracle SaaS API.
    const receivedRequests: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    const stubServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: Record<string, unknown> | null = null;
        try {
          body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
        } catch {}
        receivedRequests.push({ method: req.method || 'GET', url: req.url || '', body });
        if (req.method === 'GET' && req.url === '/api/admin/offline-releases') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify([]));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/admin/offline-releases') {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, release: { id: 77 } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
    const addr = stubServer.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const syncRes = await publishScript.syncReleaseToSaasAdmin(
        {
          version: '2.0.5',
          changelog: 'Synced release',
          patchUrl: 'https://github.com/8489mz/zsupdates/releases/download/v2.0.5/Z-ERP-Patch-v2.0.5.zip',
          sha256: 'f'.repeat(64),
          requiresPasscode: true,
          passcode: scriptCode,
          passcodeHash: scriptHashBundle.passcodeHash,
          passcodeSalt: scriptHashBundle.passcodeSalt,
          passcodeAlgo: scriptHashBundle.passcodeAlgo,
        },
        {
          ZS_SAAS_ADMIN_URL: `http://127.0.0.1:${addr.port}`,
          ZS_SAAS_ADMIN_TOKEN: 'test-session-token',
        },
      );
      assert.equal(syncRes.synced, true);
      assert.equal(syncRes.created, true);
      assert.equal(syncRes.releaseId, 77);
      const postReq = receivedRequests.find((r) => r.method === 'POST' && r.url === '/api/admin/offline-releases');
      assert.ok(postReq && postReq.body);
      assert.equal(postReq.body.passcode, scriptCode);
      assert.equal(postReq.body.passcodeHash, scriptHashBundle.passcodeHash);
      assert.equal(postReq.body.passcodeSalt, scriptHashBundle.passcodeSalt);
      assert.equal(postReq.body.passcodeAlgo, PASSCODE_ALGO_SCRYPT_V1);
    } finally {
      await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    }

    // 9. Error translator preserves specific Arabic messages for UPDATE_*_INVALID codes
    // instead of replacing them with generic 'البيانات المدخلة غير صحيحة.'.
    const registryTranslated = translateErrorMessageFromCode(
      'UPDATE_REGISTRY_INVALID',
      'Registry release has no valid SHA-256 pin',
      400,
    );
    assert.notEqual(registryTranslated, 'البيانات المدخلة غير صحيحة.');
    assert.ok(
      registryTranslated.includes('سجل التحديثات'),
      `expected specific Arabic message, got: ${registryTranslated}`,
    );

    const passcodeTranslated = translateErrorMessageFromCode(
      'UPDATE_PASSCODE_INVALID',
      'Passcode verification failed',
      400,
    );
    assert.notEqual(passcodeTranslated, 'البيانات المدخلة غير صحيحة.');
    assert.ok(
      passcodeTranslated.includes('كود تفعيل التحديث'),
      `expected specific Arabic message, got: ${passcodeTranslated}`,
    );

    process.stdout.write('offline-releases-passcode.spec: ok\n');
  } finally {
    (process as any).exit = exitOrig;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

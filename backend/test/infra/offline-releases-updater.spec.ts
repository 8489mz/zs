import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import AdmZip from 'adm-zip';
import {
  assertRegistryRelease,
  isApprovedPatchUrl,
  normalizeReleaseSha256,
} from '../../src/modules/settings/services/offline-releases/offline-releases-channel';
import {
  UPDATE_STAGES,
  isProtectedInstallPath,
  mapUpdaterErrorToArabic,
  readUpdaterStatus,
  resolveUpdaterLogPath,
} from '../../src/modules/settings/services/offline-releases/offline-releases-updater-diagnostics';
import {
  downloadArchiveWithIntegrity,
  runAtomicOfflineUpdate,
} from '../../src/modules/settings/services/offline-releases/offline-releases-updater.engine';
import {
  buildDetachedPowerShellBootstrapCommand,
  buildSanitizedUpdaterEnv,
  spawnDetachedApplyScript,
} from '../../src/modules/settings/services/offline-releases/offline-releases-process-launcher';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function buildPatchZip(
  version: string,
  options?: {
    backendCode?: string;
    frontendHtml?: string;
    extraUnsafeEntry?: string;
    corruptManifestFileSha?: boolean;
  },
): { buffer: Buffer; sha256: string } {
  const zip = new AdmZip();
  const files = [
    { path: 'backend/dist/main.js', content: options?.backendCode ?? `console.log("backend v${version}");` },
    { path: 'backend/package.json', content: JSON.stringify({ name: 'backend', version }) },
    { path: 'frontend/dist/index.html', content: options?.frontendHtml ?? `<html><body>v${version}</body></html>` },
  ];

  const manifestFiles = files.map((f) => {
    const buf = Buffer.from(f.content, 'utf8');
    zip.addFile(f.path, buf);
    const digest = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
    return {
      path: f.path,
      sha256: options?.corruptManifestFileSha && f.path === 'backend/dist/main.js' ? 'f'.repeat(64) : digest,
      size: buf.length,
    };
  });

  if (options?.extraUnsafeEntry) {
    zip.addFile('placeholder.txt', Buffer.from('evil', 'utf8'));
    const entries = zip.getEntries();
    entries[entries.length - 1].entryName = options.extraUnsafeEntry;
  }

  const manifest = {
    version,
    generatedAt: new Date().toISOString(),
    requiresPasscode: false,
    files: manifestFiles,
    expectedFolders: ['backend/dist', 'frontend/dist'],
  };
  zip.addFile('update-manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'));

  const buffer = zip.toBuffer();
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex').toLowerCase();
  return { buffer, sha256 };
}

function createSandboxInstall(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const backendDist = path.join(root, 'resources', 'app.asar.unpacked', 'electron', 'backend', 'dist');
  const frontendDist = path.join(root, 'resources', 'app.asar.unpacked', 'dist');
  const runtimeRun = path.join(root, 'runtime', 'run');
  const runtimeLogs = path.join(root, 'runtime', 'logs');
  fs.mkdirSync(backendDist, { recursive: true });
  fs.mkdirSync(frontendDist, { recursive: true });
  fs.mkdirSync(runtimeRun, { recursive: true });
  fs.mkdirSync(runtimeLogs, { recursive: true });

  fs.writeFileSync(path.join(backendDist, 'main.js'), 'console.log("backend v1.0.0");', 'utf8');
  fs.writeFileSync(
    path.join(backendDist, '..', 'package.json'),
    JSON.stringify({ name: 'backend', version: '1.0.0' }),
    'utf8',
  );
  fs.writeFileSync(path.join(frontendDist, 'index.html'), '<html><body>v1.0.0</body></html>', 'utf8');
  fs.writeFileSync(path.join(runtimeRun, '.app_version'), '1.0.0', 'ascii');
  return root;
}

function readLiveState(root: string): { backend: string; pkgVersion: string; frontend: string; appVersion: string } {
  const backend = fs.readFileSync(
    path.join(root, 'resources', 'app.asar.unpacked', 'electron', 'backend', 'dist', 'main.js'),
    'utf8',
  );
  const pkg = JSON.parse(
    fs.readFileSync(path.join(root, 'resources', 'app.asar.unpacked', 'electron', 'backend', 'package.json'), 'utf8'),
  ) as { version: string };
  const frontend = fs.readFileSync(path.join(root, 'resources', 'app.asar.unpacked', 'dist', 'index.html'), 'utf8');
  const appVersion = fs.readFileSync(path.join(root, 'runtime', 'run', '.app_version'), 'ascii').trim();
  return { backend, pkgVersion: pkg.version, frontend, appVersion };
}

async function withHttpServer(handler: http.RequestListener, fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function testFullSuccessWithDownloadRetry(): Promise<void> {
  const root = createSandboxInstall('zs-upd-ok-');
  const patch = buildPatchZip('1.2.0');
  let hits = 0;

  try {
    await withHttpServer(
      (_req, res) => {
        hits += 1;
        if (hits === 1) {
          // Simulate transient HTTP 503 on first attempt.
          res.writeHead(503, { 'content-type': 'text/plain' });
          res.end('temporary outage');
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-length': String(patch.buffer.length),
        });
        res.end(patch.buffer);
      },
      async (baseUrl) => {
        let servicesStopped = false;
        let dbBackedUp = false;
        let migrationsRan = false;
        let restarted = false;

        const result = await runAtomicOfflineUpdate({
          portableRoot: root,
          fromVersion: '1.0.0',
          targetVersion: '1.2.0',
          patchUrl: `${baseUrl}/Z-ERP-Patch-v1.2.0.zip`,
          // Verify uppercase + sha256: normalization parity with SA4.
          expectedSha256: `SHA256:${patch.sha256.toUpperCase()}`,
          expectedSizeBytes: patch.buffer.length,
          allowUnapprovedUrlForTest: true,
          downloadBackoffMs: [5, 5],
          fileLockBackoffMs: [5, 5],
          sleep: async () => undefined,
          stopServices: async () => {
            servicesStopped = true;
          },
          backupDatabase: async (backupDir) => {
            dbBackedUp = true;
            fs.writeFileSync(path.join(backupDir, 'db.snap'), 'snap-v1.0.0', 'utf8');
          },
          runMigrationsAndHealthCheck: async () => {
            migrationsRan = true;
          },
          restartApplication: async () => {
            restarted = true;
          },
        });

        assert.equal(result.ok, true, 'Full atomic update must succeed');
        assert.equal(result.attempts.download, 2, 'Download must retry once after transient 503');
        assert.equal(servicesStopped, true);
        assert.equal(dbBackedUp, true);
        assert.equal(migrationsRan, true);
        assert.equal(restarted, true);
        assert.equal(result.status.status, 'succeeded');
        assert.equal(result.status.percent, 100);

        // Verify all 8 stages are recorded in updater.log and status history.
        const recordedStages = new Set(result.status.history.map((h) => h.stage));
        for (const stage of UPDATE_STAGES) {
          assert.ok(recordedStages.has(stage), `Stage '${stage}' must be recorded in history`);
        }
        const logText = fs.readFileSync(resolveUpdaterLogPath(root), 'utf8');
        for (const stage of UPDATE_STAGES) {
          assert.ok(logText.includes(`[STAGE:${stage}]`), `updater.log must record [STAGE:${stage}]`);
        }

        const live = readLiveState(root);
        assert.equal(live.pkgVersion, '1.2.0');
        assert.equal(live.appVersion, '1.2.0');
        assert.ok(live.backend.includes('v1.2.0'));
        assert.ok(live.frontend.includes('v1.2.0'));

        // Verify persisted updater-status.json matches.
        const persisted = readUpdaterStatus(root);
        assert.equal(persisted?.status, 'succeeded');
        assert.equal(persisted?.targetVersion, '1.2.0');
      },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testSha256MismatchPreservesOldVersion(): Promise<void> {
  const root = createSandboxInstall('zs-upd-sha-');
  const patch = buildPatchZip('1.2.1');
  const localZip = path.join(root, 'tampered.zip');
  fs.writeFileSync(localZip, patch.buffer);

  try {
    const result = await runAtomicOfflineUpdate({
      portableRoot: root,
      fromVersion: '1.0.0',
      targetVersion: '1.2.1',
      localPatchPath: localZip,
      expectedSha256: '0'.repeat(64), // Wrong SHA-256
      fileLockBackoffMs: [5],
      sleep: async () => undefined,
    });

    assert.equal(result.ok, false);
    assert.equal(result.status.stage, 'verifying_sha');
    assert.equal(result.status.errorCode, 'UPDATE_SHA256_MISMATCH');
    assert.equal(result.status.status, 'failed');
    assert.match(result.status.errorMessageAr || '', /SHA-256/);

    // Old version must remain 100% intact.
    const live = readLiveState(root);
    assert.equal(live.pkgVersion, '1.0.0');
    assert.equal(live.appVersion, '1.0.0');
    assert.ok(live.backend.includes('v1.0.0'));
    assert.ok(live.frontend.includes('v1.0.0'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testContentLengthIncompleteDownload(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-upd-cl-'));
  const dest = path.join(tmpDir, 'patch.zip');
  const fullPayload = Buffer.from('PK\x03\x04' + 'A'.repeat(4096));

  try {
    // Case A: Truncated body (declared Content-Length 4100, sent 100) fails cleanly after retries.
    let callCount = 0;
    const truncatedFetch = (async () => {
      callCount += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/zip', 'content-length': String(fullPayload.length) }),
        arrayBuffer: async () => fullPayload.subarray(0, 100).buffer.slice(0, 100),
      } as unknown as Response;
    }) as typeof fetch;

    await assert.rejects(
      () =>
        downloadArchiveWithIntegrity({
          url: 'https://github.com/8489mz/zsupdates/releases/download/v1.2.2/Z-ERP-Patch-v1.2.2.zip',
          destinationPath: dest,
          expectedSizeBytes: fullPayload.length,
          fetchImpl: truncatedFetch,
          backoffMs: [1, 1],
          sleep: async () => undefined,
        }),
      (err: unknown) => {
        const e = err as { stage?: string; errorCode?: string };
        return e.stage === 'downloading' && e.errorCode === 'UPDATE_DOWNLOAD_INCOMPLETE';
      },
    );
    assert.equal(callCount, 3, 'Must retry 2 times after initial incomplete Content-Length response');
    assert.equal(fs.existsSync(dest), false, 'Incomplete archive must never be promoted to destinationPath');

    // Case B: Recovers when 3rd attempt returns complete payload matching Content-Length.
    let recoverCalls = 0;
    const recoveringFetch = (async () => {
      recoverCalls += 1;
      const slice = recoverCalls < 3 ? fullPayload.subarray(0, 50) : fullPayload;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/zip', 'content-length': String(fullPayload.length) }),
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      } as unknown as Response;
    }) as typeof fetch;

    const dl = await downloadArchiveWithIntegrity({
      url: 'https://github.com/8489mz/zsupdates/releases/download/v1.2.2/Z-ERP-Patch-v1.2.2.zip',
      destinationPath: dest,
      expectedSizeBytes: fullPayload.length,
      fetchImpl: recoveringFetch,
      backoffMs: [1, 1, 1],
      sleep: async () => undefined,
    });
    assert.equal(dl.attempts, 3);
    assert.equal(dl.bytesWritten, fullPayload.length);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testEbusyRetrySucceedsAndExhaustedLockRollsBack(): Promise<void> {
  // Part A: Transient EBUSY/EPERM (simulating Windows Defender) succeeds on retry.
  const root1 = createSandboxInstall('zs-upd-ebusy-ok-');
  const patch = buildPatchZip('1.2.3');
  const zip1 = path.join(root1, 'patch.zip');
  fs.writeFileSync(zip1, patch.buffer);

  try {
    let lockFaults = 0;
    const flakyRename = (from: string, to: string) => {
      if (lockFaults < 3) {
        lockFaults += 1;
        const code = lockFaults === 3 ? 'EPERM' : 'EBUSY';
        throw Object.assign(new Error(`${code}: resource busy or locked, rename '${from}'`), { code });
      }
      fs.renameSync(from, to);
    };

    const res = await runAtomicOfflineUpdate({
      portableRoot: root1,
      fromVersion: '1.0.0',
      targetVersion: '1.2.3',
      localPatchPath: zip1,
      expectedSha256: patch.sha256,
      fileLockBackoffMs: [2, 2, 2, 2],
      sleep: async () => undefined,
      renameImpl: flakyRename,
    });

    assert.equal(res.ok, true, 'Update must succeed once transient EBUSY/EPERM clears');
    assert.equal(res.attempts.swapRetries, 3, 'All 3 lock retries must be counted');
    assert.equal(readLiveState(root1).pkgVersion, '1.2.3');
    const logText = fs.readFileSync(resolveUpdaterLogPath(root1), 'utf8');
    assert.match(logText, /File lock retry #3/);
  } finally {
    fs.rmSync(root1, { recursive: true, force: true });
  }

  // Part B: Permanent EBUSY on frontend/dist AFTER backend/dist swapped -> automatic rollback!
  const root2 = createSandboxInstall('zs-upd-ebusy-rb-');
  const zip2 = path.join(root2, 'patch.zip');
  fs.writeFileSync(zip2, patch.buffer);

  try {
    const frontendLive = path.join(root2, 'resources', 'app.asar.unpacked', 'dist');
    const permanentLockOnFrontend = (from: string, to: string) => {
      if (path.resolve(from) === path.resolve(frontendLive) && to.endsWith('.__update_prev__')) {
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: 'EBUSY' });
      }
      fs.renameSync(from, to);
    };

    let dbRestored = false;
    const res = await runAtomicOfflineUpdate({
      portableRoot: root2,
      fromVersion: '1.0.0',
      targetVersion: '1.2.3',
      localPatchPath: zip2,
      expectedSha256: patch.sha256,
      fileLockBackoffMs: [1, 1],
      sleep: async () => undefined,
      renameImpl: permanentLockOnFrontend,
      backupDatabase: async () => undefined,
      restoreDatabase: async () => {
        dbRestored = true;
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.status.status, 'rolled_back');
    assert.equal(res.status.stage, 'applying');
    assert.equal(res.status.errorCode, 'UPDATE_FILE_LOCKED');
    assert.equal(res.status.rolledBack, true);
    assert.equal(dbRestored, true, 'Database backup must be restored on apply rollback');

    const live = readLiveState(root2);
    assert.equal(live.pkgVersion, '1.0.0', 'backend/package.json must roll back to v1.0.0');
    assert.ok(live.backend.includes('v1.0.0'), 'backend/dist must roll back to v1.0.0');
    assert.ok(live.frontend.includes('v1.0.0'), 'frontend/dist must remain v1.0.0');
    assert.equal(live.appVersion, '1.0.0');
  } finally {
    fs.rmSync(root2, { recursive: true, force: true });
  }
}

async function testRollbackOnMigrationFailure(): Promise<void> {
  const root = createSandboxInstall('zs-upd-mig-rb-');
  const patch = buildPatchZip('1.2.4');
  const zipPath = path.join(root, 'patch.zip');
  fs.writeFileSync(zipPath, patch.buffer);

  try {
    let dbRestored = false;
    const res = await runAtomicOfflineUpdate({
      portableRoot: root,
      fromVersion: '1.0.0',
      targetVersion: '1.2.4',
      localPatchPath: zipPath,
      expectedSha256: patch.sha256,
      fileLockBackoffMs: [1, 1],
      sleep: async () => undefined,
      backupDatabase: async (backupDir) => {
        fs.writeFileSync(path.join(backupDir, 'pg.snap'), 'pg-v1.0.0', 'utf8');
      },
      restoreDatabase: async (backupDir) => {
        assert.ok(fs.existsSync(path.join(backupDir, 'pg.snap')));
        dbRestored = true;
      },
      runMigrationsAndHealthCheck: async () => {
        throw new Error('Migration 2040000000999 failed: column conflict');
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.status.status, 'rolled_back');
    assert.equal(res.status.stage, 'migrating');
    assert.equal(res.status.errorCode, 'UPDATE_MIGRATION_FAILED');
    assert.equal(res.status.rolledBack, true);
    assert.equal(dbRestored, true);

    const live = readLiveState(root);
    assert.equal(live.pkgVersion, '1.0.0');
    assert.equal(live.appVersion, '1.0.0');
    assert.ok(live.backend.includes('v1.0.0'));
    assert.ok(live.frontend.includes('v1.0.0'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testZipSlipRejectedBeforeExtract(): Promise<void> {
  const root = createSandboxInstall('zs-upd-zipslip-');
  const patch = buildPatchZip('1.2.5', { extraUnsafeEntry: '../../outside-escape.dll' });
  const zipPath = path.join(root, 'evil.zip');
  fs.writeFileSync(zipPath, patch.buffer);

  try {
    const res = await runAtomicOfflineUpdate({
      portableRoot: root,
      fromVersion: '1.0.0',
      targetVersion: '1.2.5',
      localPatchPath: zipPath,
      expectedSha256: patch.sha256,
      fileLockBackoffMs: [1],
      sleep: async () => undefined,
    });

    assert.equal(res.ok, false);
    assert.equal(res.status.stage, 'extracting');
    assert.equal(res.status.errorCode, 'UPDATE_ZIP_SLIP');
    assert.equal(fs.existsSync(path.join(root, 'outside-escape.dll')), false);
    assert.equal(readLiveState(root).pkgVersion, '1.0.0');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testSa4BuildScriptParityAndPermissions(): void {
  // Load real build-update-patch helpers and verify 100% parity with offline-releases-channel.ts (SA4).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const patchBuilder = require(path.join(REPO_ROOT, 'scripts', 'build-update-patch.cjs')) as {
    buildApprovedPatchUrl: (version: string, zipName: string) => string;
    generateRandomReleasePasscode: (version: string) => string;
    normalizeSha256: (hex: string) => string;
  };

  const url = patchBuilder.buildApprovedPatchUrl('2.0.0', 'Z-ERP-Patch-v2.0.0.zip');
  const sha = patchBuilder.normalizeSha256('  SHA256:' + 'A'.repeat(64) + '  ');
  assert.equal(isApprovedPatchUrl(url), true, 'build-update-patch URL must pass SA4 isApprovedPatchUrl');
  assert.equal(normalizeReleaseSha256(sha), 'a'.repeat(64));
  const verified = assertRegistryRelease({ patch_url: url, sha256: sha });
  assert.equal(verified.patchUrl, url);
  assert.equal(verified.sha256, 'a'.repeat(64));

  // Random passcodes never repeat (no deterministic derivation).
  const code1 = patchBuilder.generateRandomReleasePasscode('2.0.0');
  const code2 = patchBuilder.generateRandomReleasePasscode('2.0.0');
  assert.notEqual(code1, code2);

  // Source pins: release build + upload scripts never point at old private repo or deterministic secret.
  const buildSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build-update-patch.cjs'), 'utf8');
  const uploadSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'upload-github-release.cjs'), 'utf8');
  assert.ok(buildSrc.includes('8489mz/zsupdates'), 'build-update-patch must target 8489mz/zsupdates');
  assert.ok(!buildSrc.includes('8489mx/zs/'), 'build-update-patch must not target old 8489mx/zs/');
  assert.ok(!buildSrc.includes('ZS_SECRET_KEY_'), 'build-update-patch must not derive deterministic passcodes');
  assert.ok(uploadSrc.includes('8489mz/zsupdates'), 'upload-github-release must default to 8489mz/zsupdates');
  assert.ok(!uploadSrc.includes("'8489mx/zs'"), 'upload-github-release must not default to 8489mx/zs');

  // Protected Program Files path detection + Arabic Administrator guidance.
  assert.equal(isProtectedInstallPath('C:\\Program Files\\ZSystems POS'), true);
  assert.equal(isProtectedInstallPath('C:\\Program Files (x86)\\ZSystems POS'), true);
  const elevMsg = mapUpdaterErrorToArabic('UPDATE_PERMISSION_DENIED', 'checking', { requiresElevation: true });
  assert.match(elevMsg, /Program Files/);
  assert.match(elevMsg, /كمسؤول/);
}

function testPowerShellScriptsSyntaxOnWindows(): void {
  const scripts = [
    path.join(REPO_ROOT, 'portable', 'tools', 'launcher', 'scripts', 'ApplyAndRestart.ps1'),
    path.join(REPO_ROOT, 'portable', 'tools', 'launcher', 'scripts', 'Apply-Update.ps1'),
  ];
  for (const scriptPath of scripts) {
    const content = fs.readFileSync(scriptPath, 'utf8');
    assert.match(content, /8489mz\/zsupdates/, `${path.basename(scriptPath)} must pin 8489mz/zsupdates`);
    assert.doesNotMatch(content, /8489mx\/zs\//, `${path.basename(scriptPath)} must not reference 8489mx/zs/`);
    assert.match(content, /ContentLength/, `${path.basename(scriptPath)} must verify Content-Length`);
    assert.match(content, /System\.IO\.Compression\.ZipFile/, `${path.basename(scriptPath)} must pre-check Zip Slip`);
    assert.match(content, /__update_prev__/, `${path.basename(scriptPath)} must perform atomic swap with prev slot`);
    assert.match(content, /updater\.log/, `${path.basename(scriptPath)} must log to updater.log`);
  }

  if (process.platform === 'win32') {
    for (const scriptPath of scripts) {
      const checkCmd =
        `$errors = $null; $tokens = $null; ` +
        `[void][System.Management.Automation.Language.Parser]::ParseFile('${scriptPath.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors); ` +
        `if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }`;
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', checkCmd], {
        stdio: 'pipe',
        windowsHide: true,
      });
    }

    // Live Windows PowerShell 5.1 execution test in an isolated portable sandbox:
    // proves real runtime parsing, UTF-8 Arabic diagnostics, SHA-256 refusal, and Zip Slip refusal.
    const psSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-ps1-live-'));
    try {
      fs.mkdirSync(path.join(psSandbox, 'config'), { recursive: true });
      fs.mkdirSync(path.join(psSandbox, 'app', 'backend', 'dist'), { recursive: true });
      fs.mkdirSync(path.join(psSandbox, 'app', 'frontend'), { recursive: true });
      fs.mkdirSync(path.join(psSandbox, 'runtime', 'run'), { recursive: true });
      fs.mkdirSync(path.join(psSandbox, 'runtime', 'logs'), { recursive: true });
      fs.mkdirSync(path.join(psSandbox, 'tools', 'launcher', 'lib'), { recursive: true });
      fs.mkdirSync(path.join(psSandbox, 'tools', 'launcher', 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(psSandbox, 'config', '.env.offline.template'), 'APP_MODE=SELF_CONTAINED\n', 'utf8');
      fs.writeFileSync(path.join(psSandbox, 'app', 'backend', 'dist', 'main.js'), 'v1-live', 'utf8');
      fs.writeFileSync(path.join(psSandbox, 'app', 'backend', 'package.json'), '{"version":"1.0.0"}', 'utf8');
      fs.writeFileSync(path.join(psSandbox, 'app', 'frontend', 'index.html'), '<html>v1</html>', 'utf8');
      fs.copyFileSync(
        path.join(REPO_ROOT, 'portable', 'tools', 'launcher', 'lib', 'Common.ps1'),
        path.join(psSandbox, 'tools', 'launcher', 'lib', 'Common.ps1'),
      );
      const sandboxApply = path.join(psSandbox, 'tools', 'launcher', 'scripts', 'ApplyAndRestart.ps1');
      fs.copyFileSync(
        path.join(REPO_ROOT, 'portable', 'tools', 'launcher', 'scripts', 'ApplyAndRestart.ps1'),
        sandboxApply,
      );

      // Live Case 1: SHA-256 mismatch aborts before touching live files and writes Arabic diagnostics.
      const goodZip = buildPatchZip('1.9.0');
      const localZipPath = path.join(psSandbox, 'runtime', 'run', 'manual.zip');
      fs.writeFileSync(localZipPath, goodZip.buffer);
      const pendingPath = path.join(psSandbox, 'runtime', 'run', '.update_pending');
      fs.writeFileSync(
        pendingPath,
        JSON.stringify({
          runId: 'ps-live-sha',
          fromVersion: '1.0.0',
          version: '1.9.0',
          patchUrl: '',
          localPatchPath: localZipPath,
          expectedSha256: '0'.repeat(64),
          backendPort: '39991',
        }),
        'utf8',
      );
      let shaExitCode = 0;
      try {
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            sandboxApply,
            '-PortableRoot',
            psSandbox,
            '-WaitBeforeApplySecs',
            '0',
          ],
          { stdio: 'pipe', windowsHide: true, timeout: 20000 },
        );
      } catch (err: unknown) {
        shaExitCode = Number((err as { status?: number }).status || 1);
      }
      assert.notEqual(shaExitCode, 0, 'ApplyAndRestart.ps1 must exit non-zero on SHA-256 mismatch');
      const shaStatus = readUpdaterStatus(psSandbox);
      assert.equal(shaStatus?.stage, 'verifying_sha');
      assert.equal(shaStatus?.errorCode, 'UPDATE_SHA256_MISMATCH');
      assert.match(shaStatus?.errorMessageAr || '', /فشل التحديث/);
      assert.equal(fs.readFileSync(path.join(psSandbox, 'app', 'backend', 'dist', 'main.js'), 'utf8'), 'v1-live');

      // Live Case 2: Zip Slip archive rejected BEFORE extracting any file.
      const slipZip = buildPatchZip('1.9.1', { extraUnsafeEntry: '../../ps-zipslip-escape.txt' });
      const slipZipPath = path.join(psSandbox, 'runtime', 'run', 'slip.zip');
      fs.writeFileSync(slipZipPath, slipZip.buffer);
      fs.writeFileSync(
        pendingPath,
        JSON.stringify({
          runId: 'ps-live-slip',
          fromVersion: '1.0.0',
          version: '1.9.1',
          patchUrl: '',
          localPatchPath: slipZipPath,
          expectedSha256: slipZip.sha256,
          backendPort: '39991',
        }),
        'utf8',
      );
      let slipExitCode = 0;
      try {
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            sandboxApply,
            '-PortableRoot',
            psSandbox,
            '-WaitBeforeApplySecs',
            '0',
          ],
          { stdio: 'pipe', windowsHide: true, timeout: 20000 },
        );
      } catch (err: unknown) {
        slipExitCode = Number((err as { status?: number }).status || 1);
      }
      assert.notEqual(slipExitCode, 0, 'ApplyAndRestart.ps1 must exit non-zero on Zip Slip');
      const slipStatus = readUpdaterStatus(psSandbox);
      assert.equal(slipStatus?.stage, 'extracting');
      assert.equal(slipStatus?.errorCode, 'UPDATE_ZIP_SLIP');
      assert.equal(fs.existsSync(path.join(psSandbox, 'runtime', 'run', 'ps-zipslip-escape.txt')), false);
      assert.equal(fs.readFileSync(path.join(psSandbox, 'app', 'backend', 'dist', 'main.js'), 'utf8'), 'v1-live');
    } finally {
      fs.rmSync(psSandbox, { recursive: true, force: true });
    }
  }
}

async function testManifestPublishingToUpdatesRepo(): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const uploader = require(path.join(REPO_ROOT, 'scripts', 'upload-github-release.cjs')) as {
    publishManifestFilesToUpdatesRepo: (
      version: string,
      opts: { token: string; repo: string; rootDir: string; apiBaseUrl: string; branch?: string },
    ) => Promise<{ versionRes: { created: boolean }; latestRes: { created: boolean } }>;
  };

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-manifest-pub-'));
  const releasesDir = path.join(tmpRoot, 'releases');
  fs.mkdirSync(releasesDir, { recursive: true });

  const validSha = 'c'.repeat(64);
  const validManifest = {
    version: '1.9.9',
    changelog: 'Test OTA manifest publish',
    patchUrl: 'https://github.com/8489mz/zsupdates/releases/download/v1.9.9/Z-ERP-Patch-v1.9.9.zip',
    sha256: validSha,
    requiresPasscode: false,
  };
  fs.writeFileSync(path.join(releasesDir, 'manifest-1.9.9.json'), JSON.stringify(validManifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(releasesDir, 'manifest-latest.json'), JSON.stringify(validManifest, null, 2), 'utf8');

  const storedFiles = new Map<string, { sha: string; content: string }>();
  storedFiles.set('releases/manifest-latest.json', {
    sha: 'oldsha123',
    content: Buffer.from('{"version":"1.9.8"}', 'utf8').toString('base64'),
  });
  const putCalls: Array<{ path: string; sha?: string; decoded: string }> = [];

  const stubServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const prefix = '/repos/8489mz/zsupdates/contents/';
    const remotePath = reqUrl.pathname.startsWith(prefix) ? reqUrl.pathname.slice(prefix.length) : '';
    if (req.method === 'GET') {
      const existing = storedFiles.get(remotePath);
      if (!existing) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Not Found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha: existing.sha, content: existing.content }));
      return;
    }
    if (req.method === 'PUT') {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { content: string; sha?: string };
        const existed = storedFiles.has(remotePath);
        const decoded = Buffer.from(parsed.content, 'base64').toString('utf8');
        putCalls.push({ path: remotePath, sha: parsed.sha, decoded });
        storedFiles.set(remotePath, { sha: 'newsha999', content: parsed.content });
        res.writeHead(existed ? 200 : 201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ content: { sha: 'newsha999' } }));
      });
      return;
    }
    res.writeHead(405);
    res.end();
  });

  await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = stubServer.address() as { port: number };
  const apiBaseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const published = await uploader.publishManifestFilesToUpdatesRepo('1.9.9', {
      token: 'test-token',
      repo: '8489mz/zsupdates',
      rootDir: tmpRoot,
      apiBaseUrl,
    });
    assert.equal(published.versionRes.created, true, 'new version manifest must be created (HTTP 201)');
    assert.equal(
      published.latestRes.created,
      false,
      'existing manifest-latest.json must be updated with sha (HTTP 200)',
    );
    assert.equal(putCalls.length, 2);
    assert.equal(putCalls[0].path, 'releases/manifest-1.9.9.json');
    assert.equal(putCalls[0].sha, undefined);
    assert.equal(putCalls[1].path, 'releases/manifest-latest.json');
    assert.equal(putCalls[1].sha, 'oldsha123');
    assert.equal(JSON.parse(putCalls[1].decoded).sha256, validSha);

    // Refuse publishing any manifest carrying a plaintext passcode
    fs.writeFileSync(
      path.join(releasesDir, 'manifest-latest.json'),
      JSON.stringify({ ...validManifest, passcode: 'LEAKED-CODE' }),
      'utf8',
    );
    await assert.rejects(
      () =>
        uploader.publishManifestFilesToUpdatesRepo('1.9.9', {
          token: 'test-token',
          repo: '8489mz/zsupdates',
          rootDir: tmpRoot,
          apiBaseUrl,
        }),
      /plaintext passcode/i,
    );
  } finally {
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testDetachedApplyScriptLauncherAndArchiveLimit(): Promise<void> {
  // 1. Bootstrap command must decode to UTF-16LE Start-Process using env vars (no raw path interpolation).
  const encoded = buildDetachedPowerShellBootstrapCommand();
  const decoded = Buffer.from(encoded, 'base64').toString('utf16le');
  assert.ok(decoded.includes('Start-Process'), 'Windows detached launcher must use Start-Process');
  assert.ok(decoded.includes('ZS_UPDATER_SCRIPT'), 'Bootstrap must pass script path via env var');
  assert.ok(decoded.includes('ZS_UPDATER_ROOT'), 'Bootstrap must pass root path via env var');
  assert.ok(decoded.includes('Quote-Arg'), 'Bootstrap must quote path args for spaces/Arabic folders');

  // 1b. Sanitized updater env must strictly strip ELECTRON_RUN_AS_NODE (case-insensitive)
  // so relaunching ZSystems POS.exe starts the GUI instead of headless Node CLI mode.
  const sanitizedEnv = buildSanitizedUpdaterEnv(
    {
      PATH: '/usr/bin',
      ELECTRON_RUN_AS_NODE: '1',
      electron_run_as_node: '1',
      ELECTRON_NO_ATTACH_CONSOLE: '1',
      NODE_OPTIONS: '--max-old-space-size=512',
      NODE_COMPILE_CACHE: '/tmp/cache',
      KEEP_ME: 'ok',
    },
    { ZS_UPDATER_ROOT: '/tmp/app' },
  );
  assert.equal(sanitizedEnv.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(sanitizedEnv.electron_run_as_node, undefined);
  assert.equal(sanitizedEnv.ELECTRON_NO_ATTACH_CONSOLE, undefined);
  assert.equal(sanitizedEnv.NODE_OPTIONS, undefined);
  assert.equal(sanitizedEnv.NODE_COMPILE_CACHE, undefined);
  assert.equal(sanitizedEnv.KEEP_ME, 'ok');
  assert.equal(sanitizedEnv.ZS_UPDATER_ROOT, '/tmp/app');

  // 2. Regression guard: offline-releases services must never spawn powershell.exe with detached: true
  // directly (libuv DETACHED_PROCESS causes Windows PowerShell 5.1 ConsoleHost to exit 0 silently).
  const applySrc = fs.readFileSync(
    path.join(
      REPO_ROOT,
      'backend',
      'src',
      'modules',
      'settings',
      'services',
      'offline-releases',
      'offline-releases-apply.ts',
    ),
    'utf8',
  );
  const zipSrc = fs.readFileSync(
    path.join(
      REPO_ROOT,
      'backend',
      'src',
      'modules',
      'settings',
      'services',
      'offline-releases',
      'offline-releases-zip-version.ts',
    ),
    'utf8',
  );
  for (const [label, src] of [
    ['offline-releases-apply.ts', applySrc],
    ['offline-releases-zip-version.ts', zipSrc],
  ]) {
    assert.ok(src.includes('spawnDetachedApplyScript'), `${label} must use spawnDetachedApplyScript`);
    assert.equal(
      /detached\s*:\s*true/.test(src),
      false,
      `${label} must not use Node detached:true directly with powershell.exe`,
    );
  }

  // 3. ApplyAndRestart.ps1 must keep UTF-8 BOM (for PS 5.1 Arabic strings) and MaxEntries >= 20000.
  const psPath = path.join(REPO_ROOT, 'portable', 'tools', 'launcher', 'scripts', 'ApplyAndRestart.ps1');
  const psBytes = fs.readFileSync(psPath);
  assert.equal(psBytes[0], 0xef, 'ApplyAndRestart.ps1 must preserve UTF-8 BOM');
  assert.equal(psBytes[1], 0xbb, 'ApplyAndRestart.ps1 must preserve UTF-8 BOM');
  assert.equal(psBytes[2], 0xbf, 'ApplyAndRestart.ps1 must preserve UTF-8 BOM');
  const psText = psBytes.toString('utf8');
  const maxEntriesMatch = psText.match(/\$MaxEntries\s*=\s*(\d+)/);
  assert.ok(maxEntriesMatch, 'ApplyAndRestart.ps1 must declare $MaxEntries');
  assert.ok(
    Number.parseInt(maxEntriesMatch[1], 10) >= 20000,
    `ApplyAndRestart.ps1 $MaxEntries (${maxEntriesMatch[1]}) must accommodate full patches (>= 20000)`,
  );
  assert.ok(
    psText.includes('ELECTRON_RUN_AS_NODE'),
    'ApplyAndRestart.ps1 must strip ELECTRON_RUN_AS_NODE defensively before relaunching Electron',
  );
  assert.ok(
    psText.includes('Stop-BundledPostgresSafe'),
    'ApplyAndRestart.ps1 must stop bundled PostgreSQL via Stop-BundledPostgresSafe so missing postmaster.pid never throws under $ErrorActionPreference=Stop',
  );

  // 4. On Windows, prove spawnDetachedApplyScript actually enters ApplyAndRestart.ps1 even in a
  // directory with spaces, parentheses, and Arabic characters.
  if (process.platform === 'win32') {
    const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-detached-test-'));
    const trickyRoot = path.join(baseTmp, 'Z Systems ERP تجريبي (v1)');
    const scriptsDir = path.join(trickyRoot, 'tools', 'launcher', 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    const copiedPs = path.join(scriptsDir, 'ApplyAndRestart.ps1');
    fs.copyFileSync(psPath, copiedPs);

    try {
      const launched = spawnDetachedApplyScript(copiedPs, trickyRoot);
      assert.equal(launched.method, 'win32-start-process');
      assert.ok(launched.pid > 0, 'Detached updater must return a valid OS PID');

      const entryLog = path.join(trickyRoot, 'runtime', 'logs', 'ps-entry.log');
      const updaterLog = path.join(trickyRoot, 'runtime', 'logs', 'updater.log');
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(entryLog) && fs.existsSync(updaterLog)) {
          const content = fs.readFileSync(updaterLog, 'utf8');
          if (content.includes('No .update_pending found')) break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.equal(fs.existsSync(entryLog), true, 'ApplyAndRestart.ps1 must enter execution and create ps-entry.log');
      assert.ok(
        fs.readFileSync(updaterLog, 'utf8').includes('ApplyAndRestart started'),
        'ApplyAndRestart.ps1 must execute past line 1 and write updater.log',
      );
    } finally {
      // Wait briefly if PowerShell is closing its handle before cleanup.
      await new Promise((r) => setTimeout(r, 300));
      fs.rmSync(baseTmp, { recursive: true, force: true });
    }
  }
}

async function main(): Promise<void> {
  await testFullSuccessWithDownloadRetry();
  await testSha256MismatchPreservesOldVersion();
  await testContentLengthIncompleteDownload();
  await testEbusyRetrySucceedsAndExhaustedLockRollsBack();
  await testRollbackOnMigrationFailure();
  await testZipSlipRejectedBeforeExtract();
  testSa4BuildScriptParityAndPermissions();
  await testManifestPublishingToUpdatesRepo();
  testPowerShellScriptsSyntaxOnWindows();
  await testDetachedApplyScriptLauncherAndArchiveLimit();
  console.log('offline-releases-updater.spec: ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

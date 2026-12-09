import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { AppError } from '../../src/common/errors/app-error';
import { mapPostgresErrorToAppError } from '../../src/common/errors/postgres-error.mapper';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { SettingsBackupService } from '../../src/modules/settings/services/settings-backup.service';
import { OfflineReleasesGitHub } from '../../src/modules/settings/services/offline-releases/offline-releases-github';

const REPO_ROOT = join(__dirname, '..', '..', '..');

interface BackupServiceInternals {
  checkUnattendedBackup(): Promise<void>;
  runAutoBackupIfDue(actor?: AuthContext | null): Promise<Record<string, unknown>>;
  assertCanRestoreBackup(auth?: AuthContext | null): void;
  ensureWritableFolder(folderPath: string): Promise<void>;
  resolveAutomatedBackupFolder(folderPath: string): Promise<string>;
}

async function testAutoBackupInternalActorAndMissingDrive(): Promise<void> {
  const capturedActors: AuthContext[] = [];
  const fakeDb = {
    selectFrom: () => ({
      select: () => ({
        where: function () {
          return this;
        },
        orderBy: () => ({
          executeTakeFirst: async () => ({ id: 1, username: 'admin', role: 'admin' }),
        }),
      }),
    }),
  };

  const service = new SettingsBackupService(
    fakeDb as never,
    { log: async () => undefined } as never,
    { invalidateTenant: () => undefined } as never,
    {
      invalidateSettingsCache: () => undefined,
      invalidateBranchesCache: () => undefined,
      invalidatePlanFeaturesCache: () => undefined,
    } as never,
  );
  const internals = service as unknown as BackupServiceInternals;

  // Override runAutoBackupIfDue to capture the actor constructed by checkUnattendedBackup
  // and verify that assertCanRestoreBackup accepts it (preventing the recurring
  // "[DesktopBackup] Auto-backup failed: عملية استعادة النسخة الاحتياطية محصورة..." bug).
  internals.runAutoBackupIfDue = async (actor?: AuthContext | null) => {
    assert.ok(actor, 'checkUnattendedBackup must pass an actor');
    capturedActors.push(actor);
    internals.assertCanRestoreBackup(actor);
    return { ok: true, ran: false, reason: 'already-succeeded' };
  };

  await internals.checkUnattendedBackup();
  assert.equal(capturedActors.length, 1, 'checkUnattendedBackup must invoke runAutoBackupIfDue once');
  assert.ok(
    capturedActors[0].permissions.includes('canManageBackups'),
    'internal desktop backup scheduler actor must include canManageBackups',
  );
  assert.ok(
    capturedActors[0].permissions.includes('canManageSettings'),
    'internal desktop backup scheduler actor must include canManageSettings',
  );

  // External HTTP callers without canManageBackups must STILL be rejected.
  assert.throws(
    () =>
      internals.assertCanRestoreBackup({
        userId: 2,
        username: 'manager',
        role: 'admin',
        permissions: ['canManageSettings'],
        sessionId: 'http-session',
        tenantId: 'default',
        accountId: 'default',
      }),
    ForbiddenException,
    'external admin without canManageBackups must remain blocked',
  );

  // Missing Windows drive root handling (e.g. legacy D:\ZS Backups on PCs without D:).
  if (process.platform === 'win32') {
    const unusedDrive = ['Q', 'V', 'X', 'Y', 'Z'].find((letter) => !existsSync(`${letter}:\\`));
    if (unusedDrive) {
      const missingPath = `${unusedDrive}:\\ZS Backups`;
      await assert.rejects(
        () => internals.ensureWritableFolder(missingPath),
        (err: unknown) => err instanceof AppError && err.code === 'BACKUP_DRIVE_NOT_FOUND',
        'ensureWritableFolder must fail with BACKUP_DRIVE_NOT_FOUND instead of raw mkdir \\\\?',
      );
      const fallbackPath = await internals.resolveAutomatedBackupFolder(missingPath);
      assert.notEqual(
        fallbackPath.toLowerCase(),
        missingPath.toLowerCase(),
        'resolveAutomatedBackupFolder must fall back away from a missing drive root',
      );
    }
  }
}

function testPostgresApplicationControlErrorMapping(): void {
  const err = Object.assign(
    new Error(
      'could not load library "W:/Z/runtime/postgres/lib/plpgsql.dll": An Application Control policy has blocked this file.',
    ),
    { code: '58P01' },
  );
  const mapped = mapPostgresErrorToAppError(err);
  assert.ok(mapped instanceof AppError, '58P01 Application Control error must map to AppError');
  assert.equal(mapped.statusCode, 503);
  assert.equal(mapped.code, 'DB_LIBRARY_BLOCKED_BY_OS_POLICY');
  assert.match(mapped.message, /Smart App Control|plpgsql\.dll/);
}

async function testGitHubUpdateCheckIgnoresHtmlCaptivePortal(): Promise<void> {
  const originalFetch = global.fetch;
  try {
    global.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        text: async () => '<!doctype html><html><body>Captive Portal Login</body></html>',
      }) as unknown as Response) as typeof fetch;

    const github = new OfflineReleasesGitHub();
    const release = await github.fetchGitHubLatestRelease();
    assert.equal(release, null, 'HTML captive portal response must return null cleanly without throwing');
  } finally {
    global.fetch = originalFetch;
  }
}

function testElectronLoadingAndMainDiagnostics(): void {
  const loadingHtmlPath = join(REPO_ROOT, 'frontend', 'electron', 'loading.html');
  const mainCjsPath = join(REPO_ROOT, 'frontend', 'electron', 'main.cjs');
  const backendMainPath = join(REPO_ROOT, 'backend', 'src', 'main.ts');
  const bootTracePath = join(REPO_ROOT, 'backend', 'src', 'boot-trace.ts');

  const loadingHtml = readFileSync(loadingHtmlPath, 'utf8');
  assert.ok(loadingHtml.includes('window.__zsSetBootProgress'), 'loading.html must expose __zsSetBootProgress');

  const stepsBlockMatch = loadingHtml.match(/const steps = \[([\s\S]*?)\];/);
  assert.ok(stepsBlockMatch, 'loading.html must keep timed startup steps');
  assert.ok(
    !/pct\s*:\s*100/.test(stepsBlockMatch[1]),
    'loading.html auto timer must NEVER jump to 100% before Electron confirms backend readiness',
  );
  assert.ok(
    !stepsBlockMatch[1].includes('اكتمل الإقلاع بنجاح'),
    'loading.html auto timer must NEVER falsely display "اكتمل الإقلاع بنجاح"',
  );

  // Verify main.cjs has valid syntax.
  execFileSync(process.execPath, ['--check', mainCjsPath], { stdio: 'pipe' });

  const mainCjs = readFileSync(mainCjsPath, 'utf8');
  assert.ok(mainCjs.includes('window.__zsSetBootProgress'), 'main.cjs must drive loading.html progress');
  assert.ok(
    mainCjs.includes('--- Backend process error:'),
    'main.cjs must write backendProcess spawn errors into backend.log',
  );
  assert.ok(
    mainCjs.includes('--- Backend Readiness Timeout after'),
    'main.cjs must write diagnostic timeout summary into backend.log',
  );

  assert.ok(existsSync(bootTracePath), 'backend/src/boot-trace.ts must exist');
  const backendMain = readFileSync(backendMainPath, 'utf8');
  assert.ok(
    backendMain.trimStart().startsWith("import './boot-trace';"),
    'backend/src/main.ts must import ./boot-trace first for immediate Electron startup trace',
  );
}

async function run(): Promise<void> {
  await testAutoBackupInternalActorAndMissingDrive();
  testPostgresApplicationControlErrorMapping();
  await testGitHubUpdateCheckIgnoresHtmlCaptivePortal();
  testElectronLoadingAndMainDiagnostics();
  console.log('desktop-startup-and-log-hardening.spec: ok');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

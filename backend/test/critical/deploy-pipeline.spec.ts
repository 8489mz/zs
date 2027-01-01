import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Guard for the production deploy and backup invariants DEPLOY-1..DEPLOY-12
// (ARCHITECTURE_INVARIANTS.md §2.7, docs/DEPLOYMENT_PIPELINE.md).
// DEPLOY-9 is the Item 5 migration-auto-revert package, now live on main (691f45ab6);
// DEPLOY-10 is the Item 7 Sentry package, now live on main (ef3a365fe);
// DEPLOY-11 is the repo Telegram-bot check script, now live on main (ef3a365fe);
// DEPLOY-12 is the auto-deploy package in this commit.
// Each of these was a real production incident on 2026-09-22: the old flow deleted dist and rebuilt
// on the 1-OCPU server (1754 failed PM2 restarts), and the nightly backup had silently not run for
// three weeks. Nothing fails functionally when these regress — production just goes down during
// every deploy or loses its backups. If one of these fails, the test is almost always right.

const ROOT = join(__dirname, '..', '..', '..');
// Normalised to LF: Windows checkouts get CRLF (core.autocrlf) and the regexes below match on \n.
const read = (relative: string) => readFileSync(join(ROOT, relative), 'utf8').replace(/\r\n/g, '\n');

const workflow = read('.github/workflows/deploy-oracle.yml');
const ciFull = read('.github/workflows/ci-full.yml');
const documentation = read('.github/workflows/documentation-integrity.yml');
const apkWorkflow = read('.github/workflows/build-van-rep-apk.yml');
const androidBuildGradle = read('frontend/android/app/build.gradle');
const deployDoc = read('docs/DEPLOYMENT_PIPELINE.md');
const invariants = read('ARCHITECTURE_INVARIANTS.md');
const backupScript = read('deploy/scripts/zsystems-backup.sh');
const restoreScript = read('deploy/scripts/zsystems-restore.sh');
const drillScript = read('deploy/scripts/zsystems-restore-drill.sh');
const watchScript = read('deploy/scripts/zsystems-watch.sh');

function remoteScript(): string {
  // Extracted 2026-12-21: server logic lives in scripts/deploy/
  // (oracle-remote.sh streamed over SSH, ensure-db-roles.sh sourced by
  // it at stage 4b) so the YAML stays far under GitHub's 21,000-char
  // compiled-expression cap and both scripts are bash -n checkable.
  assert.ok(
    workflow.startsWith('name: Deploy to Oracle SaaS Server\n'),
    'workflow name line 1 must be Deploy to Oracle SaaS Server',
  );
  assert.ok(
    workflow.includes(
      '"DEPLOY_SHA=$DEPLOY_SHA ZS_APPLY_NGINX=$ZS_APPLY_NGINX ZS_DEPLOY_FAST_PATH=$ZS_DEPLOY_FAST_PATH ZS_MIGRATE_FROM_JS=$ZS_MIGRATE_FROM_JS bash -s" < scripts/deploy/oracle-remote.sh',
    ),
    'workflow must stream scripts/deploy/oracle-remote.sh over SSH',
  );
  assert.ok(!workflow.includes("<< 'REMOTE'"), 'server script must not live in a YAML heredoc again');
  assert.ok(workflow.length < 21000, `workflow YAML is ${workflow.length} chars; must stay under the 21000 cap`);
  const oracleRemote = read('scripts/deploy/oracle-remote.sh');
  const ensureRoles = read('scripts/deploy/ensure-db-roles.sh');
  assert.ok(
    oracleRemote.includes('. "$TARGET_DIR/scripts/deploy/ensure-db-roles.sh"'),
    'oracle-remote.sh must source ensure-db-roles.sh at stage 4b',
  );
  assert.ok(
    oracleRemote.includes('APP_ENV_FILE="$TARGET_DIR/backend/.env"'),
    'zs env path must be the explicit $TARGET_DIR/backend/.env, never searched for',
  );
  assert.ok(
    !/for f in[^\n]*\.env/.test(oracleRemote + ensureRoles),
    'env file must never be located by searching candidate paths (multi-project server)',
  );
  return ensureRoles + '\n' + oracleRemote;
}

// DEPLOY-1: nothing is built on the production server.
function testNoBuildOnServer(): void {
  const remote = remoteScript();
  for (const forbidden of [/npm run build/, /vite(\.js)? build/, /nest build/, /tsc\b/]) {
    assert.ok(!forbidden.test(remote), `the server step must not build (found ${forbidden}) — build on the runner`);
  }
  const runnerPart = workflow.replace(remote, '');
  assert.ok(
    /working-directory: backend[\s\S]*?npm run build/.test(runnerPart),
    'backend must be built on the GitHub runner',
  );
  assert.ok(
    /working-directory: frontend[\s\S]*?npm run build/.test(runnerPart),
    'frontend must be built on the GitHub runner',
  );
  assert.ok(
    /tar -czf release\.tgz backend\/dist frontend\/dist/.test(runnerPart),
    'the prebuilt dist folders are shipped as release.tgz',
  );
}

// DEPLOY-2: the live dist folders are never deleted before the new build is in place.
function testNoLiveDistDeletion(): void {
  const remote = remoteScript();
  assert.ok(
    !/rm -rf ("?\$TARGET_DIR\/)?(backend\/|frontend\/)?dist"?\s*$/m.test(remote),
    'never rm -rf a live dist folder',
  );
  assert.ok(
    /swap_in "\$TARGET_DIR\/backend\/dist"/.test(remote),
    'backend/dist is replaced by swap_in (mv), not rebuilt in place',
  );
  assert.ok(
    /swap_in "\$TARGET_DIR\/frontend\/dist"/.test(remote),
    'frontend/dist is replaced by swap_in (mv), not rebuilt in place',
  );
}

// DEPLOY-3: migrations run before the new code goes live; a failed health check rolls back.
function testMigrationOrderAndRollback(): void {
  const remote = remoteScript();
  const migrateAt = remote.indexOf('npm run migration:run');
  const backupAt = remote.indexOf('zsystems-backup.sh" hourly');
  const swapAt = remote.indexOf('swap_in "$TARGET_DIR/backend/dist"');
  const reloadAt = remote.indexOf('pm2 reload zsystems-backend');
  assert.ok(
    backupAt > -1 && migrateAt > -1 && swapAt > -1 && reloadAt > -1,
    'backup, migrate, swap and reload must all be present',
  );
  assert.ok(
    backupAt < migrateAt && migrateAt < swapAt && swapAt < reloadAt,
    'order must be: encrypted backup -> migrate -> swap -> reload',
  );
  assert.ok(
    /rollback_to_previous\(\) \{[\s\S]*?stop_backend_verified[\s\S]*?swap_back "\$TARGET_DIR\/backend\/dist"[\s\S]*?restore_db_to_pre_deploy[\s\S]*?restart_backend[\s\S]*?check_health/.test(
      remote,
    ),
    'rollback must verify the writer stopped, swap the previous build back, restore the DB, restart and re-check',
  );
  assert.ok(
    /if ! check_health; then[\s\S]*?rollback_to_previous[\s\S]*?exit 1/.test(remote),
    'an unhealthy deploy must roll back to the previous build and fail the job',
  );
  // Liquidation F8: the new build proves health on a loopback-only
  // preflight port BEFORE the swap/reload opens external traffic,
  // and every pm2 stop is verified (no unverified stop remains).
  const preflightAt = remote.indexOf('5b-preflight-health');
  assert.ok(
    preflightAt > -1 && preflightAt < swapAt && /check_health "\$PREFLIGHT_PORT"/.test(remote),
    'local preflight health must pass before the swap opens external traffic',
  );
  // Deploy 691: the staged dist has no node_modules beside it and
  // crashed on its first require. The production deps (stage 2,
  // new lockfile) are symlinked beside the staged dist before the
  // preflight launches, and a completed rollback is never stopped
  // and reloaded a second time by the exit trap.
  const depsLinkAt = remote.indexOf('ln -s "$TARGET_DIR/backend/node_modules" "$STAGE_DIR/backend/node_modules"');
  const preflightLaunchAt = remote.indexOf('node --env-file="$APP_ENV_FILE" "$STAGE_DIR/backend/dist/main.js"');
  assert.ok(
    depsLinkAt > preflightAt && preflightLaunchAt > depsLinkAt && depsLinkAt < swapAt,
    'staged preflight must resolve production deps via the node_modules symlink before it launches',
  );
  assert.ok(
    /rollback_to_previous\(\) \{[\s\S]*?restart_backend[\s\S]*?check_health[\s\S]*?DEPLOY_ROLLBACK_DONE=1/.test(
      remote,
    ) && /DEPLOY_ROLLBACK_DONE" != "1"/.test(remote),
    'exit trap must leave a rollback-restarted previous build running, not stop/reload it again',
  );
  // Deploy 696: a leftover preflight held port 3100, so the deploy
  // migrated, refused at the preflight gate, and rolled back. The
  // listener is identified (ss, fuser fallback) and only a verified
  // stale zs preflight (node running the staged/live dist/main, or
  // a relative dist/main from this app's backend cwd) is terminated
  // TERM-then-KILL with the port proven free; an unknown listener
  // is never signalled and still refuses fail-closed. Clearing runs
  // at the maintenance window (before backup/migrations, so the
  // stale writer cannot write through them) and again at 5b.
  const clearCalls = remote.match(/if ! clear_stale_preflight_port; then/g) || [];
  assert.equal(clearCalls.length, 2, 'stale-preflight clearing must run at maintenance and at the preflight gate');
  assert.ok(
    remote.indexOf('if ! clear_stale_preflight_port; then') < backupAt,
    'the first stale-preflight clear must precede the pre-migration backup',
  );
  assert.ok(
    remote.lastIndexOf('if ! clear_stale_preflight_port; then') > preflightAt &&
      remote.lastIndexOf('if ! clear_stale_preflight_port; then') < preflightLaunchAt,
    'the preflight gate must clear/identify the port listener before launching',
  );
  assert.ok(/ss -ltnp "sport = :\$PREFLIGHT_PORT"/.test(remote), 'the port listener must be identified via ss');
  assert.ok(/fuser -n tcp "\$PREFLIGHT_PORT"/.test(remote), 'fuser must remain the listener-identification fallback');
  const clearBody = remote.match(/\nclear_stale_preflight_port\(\) \{([\s\S]*?)\n\}/);
  assert.ok(clearBody, 'clear_stale_preflight_port must exist');
  assert.ok(
    clearBody[1].indexOf('is_stale_preflight_pid "$pid"') > -1 &&
      clearBody[1].indexOf('is_stale_preflight_pid "$pid"') <
        clearBody[1].indexOf('kill_preflight_pid_verified "$pid" 1') &&
      /not a stale zs preflight/.test(clearBody[1]) &&
      /wait_preflight_port_free/.test(clearBody[1]),
    'every listener must be identity-verified before any kill, unknown listeners refuse, and the port must be proven free',
  );
  assert.ok(
    /\$STAGE_DIR\/backend\/dist\/main\.js/.test(remote) &&
      /\$TARGET_DIR\/backend\/dist\/main\.js/.test(remote) &&
      /"\$TARGET_DIR\/backend"\|"\$STAGE_DIR\/backend"/.test(remote),
    'stale identity must be this app staged/live dist/main, or relative dist/main from this app backend cwd only',
  );
  const killBody = remote.match(/\nkill_preflight_pid_verified\(\) \{([\s\S]*?)\n\}/);
  assert.ok(killBody, 'kill_preflight_pid_verified must exist');
  assert.ok(
    killBody[1].indexOf('kill -TERM "$pid"') > -1 &&
      killBody[1].indexOf('kill -TERM "$pid"') < killBody[1].indexOf('kill -KILL "$pid"'),
    'a stale preflight must get TERM and a grace window before KILL',
  );
  // The preflight pid must be the node process itself (exec), not a
  // wrapper subshell whose death can orphan the listener, and
  // stop_preflight must always kill, wait/reap, and return 0 so the
  // EXIT trap/rollback can never abort on it; a preflight that did
  // not stop verified blocks both the DB revert and the swap.
  assert.ok(
    remote.includes('exec env HOST=127.0.0.1 PORT="$PREFLIGHT_PORT"'),
    'preflight must exec node so PREFLIGHT_PID is the node process itself',
  );
  const stopBody = remote.match(/\nstop_preflight\(\) \{([\s\S]*?)\n\}/);
  assert.ok(stopBody, 'stop_preflight must exist');
  assert.ok(
    /kill_preflight_pid_verified "\$pid" 0/.test(stopBody[1]) &&
      /wait "\$pid"/.test(stopBody[1]) &&
      /return 0/.test(stopBody[1]),
    'stop_preflight must kill verified, wait/reap, and always return 0 for trap/rollback safety',
  );
  assert.ok(
    /restore_db_to_pre_deploy\(\) \{[\s\S]*?stop_preflight[\s\S]*?\[ -n "\$PREFLIGHT_PID" \][\s\S]*?NOT reverting the database under an active writer/.test(
      remote,
    ),
    'the DB revert must refuse while the preflight writer is not verified stopped',
  );
  assert.ok(
    /stop_preflight\nif \[ -n "\$PREFLIGHT_PID" \] \|\| ! wait_preflight_port_free; then[\s\S]*?rollback_to_previous/.test(
      remote,
    ),
    'external traffic must not open beside a preflight that did not stop verified',
  );
  assert.equal(
    invariants.split('INV-DEPLOY-STALE-PREFLIGHT-PORT').length - 1,
    1,
    'the stale-preflight invariant entry must exist exactly once',
  );
  assert.ok(!/pm2 stop[^\n]*\|\| true/.test(remote), 'no unverified pm2 stop may remain');
  assert.ok(
    /stop_backend_verified\(\) \{[\s\S]*?pm2 pid/.test(remote),
    'the stop verification must confirm no live backend pid remains',
  );
  assert.ok(/set -euo pipefail/.test(remote), 'the server step must stop on the first error');
}

// DEPLOY-9: a failed deploy leaves the DATABASE at the pre-deploy schema, not
// just the folders. Before the fix the remote script rolled only the folders
// back: a failed migration left already-applied migrations in place, and a
// health-check failure left the new schema under the old code.
function testMigrationAutoRevert(): void {
  const remote = remoteScript();
  // The pre-deploy schema is recorded BEFORE the migrate step, fail-closed.
  const listAt = remote.indexOf('npm run --silent migration:list');
  const migrateAt = remote.indexOf('npm run migration:run');
  assert.ok(
    listAt > -1 && migrateAt > -1 && listAt < migrateAt,
    'the pre-deploy migration list must be captured before migration:run',
  );
  assert.ok(
    /PRE_MIGRATION_COUNT/.test(remote) && /refusing to deploy/.test(remote),
    'a missing or empty pre-deploy migration list must refuse the deploy, not migrate blind',
  );
  // Migration failure traps into the DB decision instead of aborting with the schema half-applied.
  assert.ok(
    /if ! npm run migration:run; then[\s\S]*?restore_db_to_pre_deploy[\s\S]*?exit 1/.test(remote),
    'a failed migration:run must restore the database to the pre-deploy schema and fail the job',
  );
  // The revert loop uses one `down` per migration and verifies the count drops:
  // Kysely's migrateDown silently skips a migration with no `down` and still
  // exits 0, so an exit code alone proves nothing.
  assert.ok(/npm run migration:revert/.test(remote), 'the revert loop must call migration:revert');
  assert.ok(
    /did not reduce the applied count/.test(remote),
    'a revert that does not reduce the applied count must fall through to the backup restore',
  );
  // Last resort: the step-4 hourly backup. zsystems-restore.sh cannot do this
  // (daily bundles only, and `full` refuses a non-empty database), so the
  // script restores the encrypted hourly pg_dump itself, with the drill's recipe.
  assert.ok(/zsystems_hourly_\*\.sql\.gz\.enc/.test(remote), 'the restore source must be the step-4 hourly backup');
  assert.ok(
    /openssl enc -d -aes-256-cbc -pbkdf2/.test(remote),
    'the hourly backup must be decrypted with the drill recipe',
  );
  // Prompt 3 [F8]: the live database is NEVER dropped — it is
  // renamed to a preserved snapshot before the dump is restored
  // into a fresh database, and maintenance stops the app before
  // the backup so no write can be lost by a restore.
  assert.ok(
    !/DROP DATABASE[^\n]*zsystems_db/.test(remote),
    'the live database must never be dropped by a deploy restore',
  );
  assert.ok(
    /ALTER DATABASE zsystems_db RENAME TO \$preserved_db/.test(remote),
    'the live database must be preserved by rename before the dump is restored',
  );
  const maintenanceAt = remote.indexOf('3b-maintenance-window');
  assert.ok(
    maintenanceAt > -1 && maintenanceAt < remote.indexOf('zsystems-backup.sh" hourly'),
    'the maintenance write-block must start before the pre-migration backup',
  );
  assert.ok(
    /CREATE DATABASE zsystems_db/.test(remote),
    'the live database must be recreated before the dump is restored into it',
  );
  assert.ok(/grep -c "\^ERROR"/.test(remote), 'errors during the restore must be counted, not ignored');
  // Health-check failure applies the same DB decision instead of folder-only rollback, then re-checks.
  assert.ok(
    /rollback_to_previous\(\) \{[\s\S]*?swap_back "\$TARGET_DIR\/backend\/dist"[\s\S]*?restore_db_to_pre_deploy[\s\S]*?check_health/.test(
      remote,
    ) && /if ! check_health; then[\s\S]*?rollback_to_previous[\s\S]*?exit 1/.test(remote),
    'an unhealthy deploy must restore the database to the pre-deploy schema, re-check health, and fail the job',
  );
  // F8: the DB decision itself refuses to run under an active writer.
  assert.ok(
    /restore_db_to_pre_deploy\(\) \{[\s\S]*?stop_backend_verified[\s\S]*?revert_migrations_to_pre_deploy/.test(remote),
    'restore_db_to_pre_deploy must verify the writer stopped before any revert/restore',
  );
  // The failure alert still fires: the Telegram step runs on job failure.
  assert.ok(
    /if: failure\(\)/.test(workflow) && /TELEGRAM_BOT_TOKEN/.test(workflow),
    'a failed or rolled-back deploy must still send the Telegram failure alert',
  );
}

// DEPLOY-4: the commit that passed CI is the one deployed.
function testDeploysTestedCommit(): void {
  // One run per push to main: checks first (workflow_call), deploy
  // job needs both — no separate workflow_run deploy run that can
  // start while a newer SHA is still being checked.
  assert.ok(
    /\non:[\s\S]*?\n {2}push:\n {4}branches:\n {6}- main/.test(workflow),
    'deploy workflow must trigger on push to main (checks + deploy in one run)',
  );
  assert.ok(!/workflow_run:/.test(workflow), 'the parallel workflow_run deploy trigger must stay removed');
  assert.ok(/workflow_dispatch:/.test(workflow), 'production deployment must support workflow_dispatch');
  assert.ok(
    /needs: \[ci-full, documentation\]/.test(workflow),
    'deploy job must need both ci-full and Documentation integrity',
  );
  assert.ok(
    /DEPLOY_SHA: \$\{\{ github\.sha \}\}/.test(workflow),
    'deployment must pin the exact checked commit (github.sha)',
  );
  assert.ok(
    /ref: \$\{\{ env\.DEPLOY_SHA \}\}/.test(workflow),
    'checkout must use the pinned DEPLOY_SHA, not a newer main',
  );
  assert.ok(/git reset --hard "\$DEPLOY_SHA"/.test(remoteScript()), 'server must reset to the exact CI-verified SHA');
  assert.ok(
    /group: deploy-oracle-saas\n\s+cancel-in-progress: false/.test(workflow),
    'deploy job must serialise with cancel-in-progress: false (no overlapping deploys, never cancelled mid-swap)',
  );
  assert.ok(
    /secrets\.ORACLE_SSH_KNOWN_HOSTS/.test(workflow) &&
      !/StrictHostKeyChecking=no/.test(workflow) &&
      (workflow.match(/StrictHostKeyChecking=yes/g) || []).length === 2,
    'both SSH operations must verify the pinned production host key',
  );
}

// DEPLOY-5: the backup produces a valid dump.
function testBackupScript(): void {
  assert.ok(!/docker exec[^\n|]*\s-t\b/.test(backupScript), 'docker exec -t injects \\r into the SQL dump');
  assert.ok(/set -euo pipefail/.test(backupScript), 'a failed pg_dump must fail the backup, not write an empty file');
  assert.ok(
    /PostgreSQL database dump complete/.test(backupScript),
    'the dump must be verified complete before it is kept',
  );
  assert.ok(
    /\/etc\/zsystems\/backup-par-url/.test(backupScript),
    'the off-site upload URL is read from the server, not the repo',
  );
  assert.ok(
    /refusing to create or upload an unencrypted backup/.test(backupScript),
    'backups must fail closed when the encryption passphrase is missing',
  );
  assert.ok(
    /encrypted full-database fallback/.test(backupScript),
    'a failed bundle must fall back to an encrypted dump, never a raw dump',
  );
  assert.ok(
    !/uploading the plain database dump instead/.test(backupScript),
    'raw database dumps must never be uploaded',
  );
}

// DEPLOY-6: no Object Storage pre-authenticated URL is ever committed (the repo is public).
function testNoCommittedParUrl(): void {
  const par = /objectstorage\.[a-z0-9-]+\.oraclecloud\.com\/p\//;
  for (const [name, text] of [
    ['deploy-oracle.yml', workflow],
    ['zsystems-backup.sh', backupScript],
  ] as const) {
    assert.ok(!par.test(text), `${name} must not contain a pre-authenticated request URL`);
  }
}

// DEPLOY-7: the hourly copy exists, is encrypted, and cleans up after itself.
// A daily-only backup means an outage at 5pm loses a full working day (RPO = 24h). The hourly mode
// cuts that to one hour. Two things make it safe rather than merely frequent: it must be encrypted
// before it leaves the server, and it must delete its own old copies — 24 files a day with no
// retention fills both the disk and a Free Tier bucket.
function testHourlyBackupMode(): void {
  assert.ok(/MODE="\$\{1:-daily\}"/.test(backupScript), 'the backup script must take a daily|hourly mode');
  assert.ok(/daily\|hourly\)/.test(backupScript), 'an unknown mode must be rejected, not silently treated as daily');
  assert.ok(
    /zsystems_hourly_/.test(backupScript),
    'the hourly copy needs its own filename prefix so retention can target it',
  );
  assert.ok(
    /openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -md sha256[^\n]*-pass "file:\$PASSPHRASE_FILE"/.test(backupScript),
    'the hourly copy must be encrypted with the unified PBKDF2 200000 sha256 scheme before it is uploaded',
  );
  assert.ok(
    /name "zsystems_hourly_\*" -mtime \+"\$HOURLY_KEEP_DAYS" -delete/.test(backupScript),
    'hourly copies must expire locally',
  );
  assert.ok(
    /--min-age "\$\{GDRIVE_HOURLY_KEEP_DAYS\}d"[\s\S]{0,120}zsystems_hourly_/.test(backupScript),
    'hourly copies must expire off-site too',
  );
  assert.ok(/zsystems_hourly_\*' -mmin/.test(watchScript), 'the watchdog must notice when hourly backups stop');
}

// DEPLOY-8: the weekly restore drill exists and can never touch the live database.
// A backup that has never been restored is a file, not a backup. The drill restores the newest copy
// into a throwaway database and compares it with production — but the only thing worse than an
// unverified backup is a verification that damages what it was meant to protect, so most of this
// guard is about what the drill is forbidden to do.
function testRestoreDrill(): void {
  assert.ok(/DRILL_DB="zsystems_restore_drill"/.test(drillScript), 'the drill must restore into its own database');
  assert.ok(/CREATE DATABASE \$DRILL_DB/.test(drillScript), 'the drill creates its scratch database');
  assert.ok(/DROP DATABASE IF EXISTS \$DRILL_DB/.test(drillScript), 'the drill drops its scratch database');
  assert.ok(/trap cleanup EXIT/.test(drillScript), 'the scratch database must be dropped even when the drill fails');

  // Nothing in the drill may drop, truncate, delete from or write to the production database.
  const forbidden: RegExp[] = [
    /DROP DATABASE[^\n]*\$DB_NAME/,
    /DROP DATABASE[^\n]*zsystems_db\b/,
    /TRUNCATE/i,
    /DELETE FROM/i,
    /UPDATE\s+\w+\s+SET/i,
  ];
  for (const pattern of forbidden) {
    assert.ok(!pattern.test(drillScript), `the restore drill must never write to production (found ${pattern})`);
  }
  const liveQueries = drillScript.match(/live_q "[^"]+"/g) || [];
  assert.ok(liveQueries.length > 0, 'the drill must compare the restored copy against production');
  for (const query of liveQueries) {
    assert.ok(
      /^live_q "select /i.test(query),
      `every production query in the drill must be read-only (found ${query})`,
    );
  }

  // What it actually verifies: a restore that "succeeds" into an empty database proves nothing.
  assert.ok(
    /PostgreSQL database dump complete/.test(drillScript),
    'the drill must reject a truncated dump before restoring it',
  );
  assert.ok(/grep -c "\^ERROR"/.test(drillScript), 'errors during the restore must be counted, not ignored');
  assert.ok(
    /pg_constraint where contype='f'/.test(drillScript),
    'the drill must compare foreign keys (the O65 failure mode)',
  );
  // The first real run reported "a constraint was dropped" with no name, and identifying it took a
  // full manual diagnosis. An alert that cannot be acted on without a second investigation is half
  // an alert, so the drill must name the constraint and quote the error.
  assert.ok(/MISSING_FK=/.test(drillScript), 'a dropped foreign key must be named in the alert');
  assert.ok(/FIRST_ERROR=/.test(drillScript), 'the first restore error must be quoted in the alert');
  assert.ok(/kysely_migration/.test(drillScript), 'the drill must reject a copy older than the live schema');
  assert.ok(/RESTORE DRILL OK/.test(drillScript), 'a successful drill must leave a line the watchdog can look for');
  assert.ok(/RESTORE DRILL OK/.test(watchScript), 'the watchdog must notice a failed or missing drill');
}

// DEPLOY-10: the live frontend build must be able to carry the Sentry DSN.
// Vite inlines import.meta.env at BUILD time (frontend/src/lib/error-tracking.ts reads
// VITE_ERROR_TRACKING_ENABLED / VITE_SENTRY_DSN from import.meta.env), so a DSN added later
// on the server can never reach the shipped bundle. Before this fix the "Build frontend"
// step passed only four VITE_ vars and dropped the DSN entirely: the frontend half of
// Sentry was unreachable by configuration alone, no matter what was set in GitHub or on
// the server. The backend half needs no workflow change — its env comes from the
// server-side .env file (deploy-oracle.yml step 6), which the repo never writes; whether
// ERROR_TRACKING_ENABLED / SENTRY_DSN are set there is a live-server check, recorded in
// docs (sentry-live-check.md), not something this guard can prove from the repo.
function testSentryFrontendBuildEnv(): void {
  const frontendBuild = workflow.match(/- name: Build frontend\n([\s\S]*?)\n\s*- name: Package release/);
  assert.ok(frontendBuild, 'the "Build frontend" step must exist before "Package release"');
  const env = frontendBuild[1];
  assert.ok(
    /VITE_ERROR_TRACKING_ENABLED: \$\{\{ vars\.VITE_ERROR_TRACKING_ENABLED \|\| 'false' \}\}/.test(env),
    'the frontend build must pass VITE_ERROR_TRACKING_ENABLED from vars, defaulting to false (tracking off until enabled)',
  );
  assert.ok(
    /VITE_SENTRY_DSN: \$\{\{ secrets\.VITE_SENTRY_DSN \|\| '' \}\}/.test(env),
    'the frontend build must pass VITE_SENTRY_DSN from secrets, defaulting to empty (no DSN baked in by accident)',
  );
  assert.ok(
    !/ingest\.sentry\.io/.test(workflow),
    'no literal Sentry DSN may ever be committed — the DSN comes from the secret, never from the repo',
  );
}

// DEPLOY-11: the repo's own Telegram bot must be provably postable, and the
// existing Telegram alert paths must stay wired. Three places already alert
// through the same Bot API call (POST api.telegram.org/bot<token>/sendMessage):
// deploy-oracle.yml (deploy failure / rollback), uptime-watch.yml (up/down
// state change), and TelegramAlertsService via the health controller (DB-down
// incident + the super-admin POST /api/health/telegram-test endpoint). All
// three read TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID from the environment only.
// backend/scripts/check-telegram-alerts.cjs proves that half of the chain:
// presence, token validity (getMe) and chat reachability (getChat), plus an
// opt-in --send-test message — and it fails closed (exit 1, naming the
// missing var) when the secrets are absent, without ever printing a value.
// Sentry alerts are NOT covered here and must not be confused with this
// bot: they travel via Sentry's own Telegram Alerts Bot, a dashboard
// integration with no repo code (sentry-live-check.md §7). The live
// getMe/getChat success path cannot run from a machine without a route to
// api.telegram.org — it is proven on the server, where the secrets live;
// this guard pins the fail-closed behaviour and the --check-only green path,
// which need no network.
function testTelegramAlertsCheck(): void {
  const scriptPath = join(ROOT, 'backend', 'scripts', 'check-telegram-alerts.cjs');
  const script = read('backend/scripts/check-telegram-alerts.cjs');
  assert.ok(
    /process\.env\.TELEGRAM_BOT_TOKEN/.test(script),
    'the Telegram check script must read the bot token from the environment, never from the repo',
  );
  assert.ok(
    /process\.env\.TELEGRAM_CHAT_ID/.test(script),
    'the Telegram check script must read the chat id from the environment, never from the repo',
  );
  assert.ok(
    !/bot\d{6,}:/.test(script),
    'no literal Telegram bot token may ever be committed — the token comes from the secret, never from the repo',
  );
  for (const line of script.split('\n')) {
    if (/console\.(log|error|warn)\(/.test(line)) {
      assert.ok(
        !/\b(botToken|chatId)\b/.test(line),
        `no console line in the Telegram check script may log a secret value (${line.trim().slice(0, 80)})`,
      );
    }
  }
  // The existing alert paths must stay wired: deploy failure alert and the
  // uptime state-change alert both still call sendMessage with the secrets.
  assert.ok(
    /Send Telegram Deployment Notification/.test(workflow) && /if: failure\(\)/.test(workflow),
    'the deploy workflow must keep its failure-only Telegram notification step',
  );
  const uptimeWorkflow = read('.github/workflows/uptime-watch.yml');
  assert.ok(
    /TELEGRAM_BOT_TOKEN/.test(uptimeWorkflow) && /sendMessage/.test(uptimeWorkflow),
    'the uptime-watch workflow must keep its Telegram state-change alert',
  );

  const scrubbedEnv: Record<string, string | undefined> = { ...process.env };
  delete scrubbedEnv.TELEGRAM_BOT_TOKEN;
  delete scrubbedEnv.TELEGRAM_CHAT_ID;
  const runScript = (args: string[], env: Record<string, string | undefined>) =>
    spawnSync(process.execPath, [scriptPath, ...args], { env, encoding: 'utf8', timeout: 30000 });

  // No secrets at all: exit 1, naming the missing token first.
  const noEnv = runScript([], scrubbedEnv);
  assert.equal(noEnv.status, 1, 'the Telegram check must fail closed with no secrets set');
  assert.ok(/TELEGRAM_BOT_TOKEN/.test(noEnv.stderr), 'the failure must name the missing TELEGRAM_BOT_TOKEN');
  // Token only: exit 1, naming the missing chat id.
  const tokenOnly = runScript([], { ...scrubbedEnv, TELEGRAM_BOT_TOKEN: 'dummy-token-for-test' });
  assert.equal(tokenOnly.status, 1, 'the Telegram check must fail closed with only the token set');
  assert.ok(/TELEGRAM_CHAT_ID/.test(tokenOnly.stderr), 'the failure must name the missing TELEGRAM_CHAT_ID');
  assert.ok(
    !/dummy-token-for-test/.test(tokenOnly.stdout + tokenOnly.stderr),
    'the Telegram check must never echo a secret value',
  );
  // Both set, presence only: exit 0 with no network involved.
  const checkOnly = runScript(['--check-only'], {
    ...scrubbedEnv,
    TELEGRAM_BOT_TOKEN: 'dummy-token-for-test',
    TELEGRAM_CHAT_ID: 'dummy-chat-for-test',
  });
  assert.equal(checkOnly.status, 0, 'the Telegram check --check-only must pass when both vars are set');
  assert.ok(
    !/dummy-token-for-test|dummy-chat-for-test/.test(checkOnly.stdout + checkOnly.stderr),
    'the Telegram check must never echo a secret value',
  );
  // Both dummy, live verification: exit 1 — a dummy token is rejected by
  // Telegram, and a machine with no route to api.telegram.org fails the
  // same way. Either way the script must fail closed and leak nothing.
  const live = runScript([], {
    ...scrubbedEnv,
    TELEGRAM_BOT_TOKEN: 'dummy-token-for-test',
    TELEGRAM_CHAT_ID: 'dummy-chat-for-test',
  });
  assert.equal(live.status, 1, 'the Telegram check must fail closed for an invalid token');
  assert.ok(
    !/dummy-token-for-test|dummy-chat-for-test/.test(live.stdout + live.stderr),
    'the Telegram check must never echo a secret value',
  );
}

// DEPLOY-12: a push to main runs the full suite and deploys itself when green.
// Since the deploy-gate restructure (2026-12-27) that is ONE run:
// deploy-oracle.yml triggers on push to main, calls ci-full and
// Documentation integrity as reusable workflows (workflow_call), and
// its deploy job needs both. ci-full keeps direct dispatch + PR
// triggers (checks only); Documentation keeps its PR trigger. Neither
// keeps a push trigger — a standalone main run would duplicate the
// called run and re-open the parallel-deploy race.
function testAutoDeploy(): void {
  assert.ok(/workflow_call:/.test(ciFull), 'ci-full must be callable via workflow_call');
  assert.ok(!/^ {2}push:/m.test(ciFull), 'ci-full must not duplicate the called main run with its own push trigger');
  assert.ok(/workflow_dispatch:/.test(ciFull), 'ci-full must keep its manual dispatch trigger');
  assert.ok(/pull_request:/.test(ciFull), 'ci-full must keep its pull-request trigger');
  assert.ok(/workflow_call:/.test(documentation), 'Documentation integrity must be callable via workflow_call');
  assert.ok(
    !/^ {2}push:/m.test(documentation),
    'Documentation integrity must not duplicate the called main run with its own push trigger',
  );
  assert.ok(/pull_request:/.test(documentation), 'Documentation integrity must keep its pull-request trigger');
  // ci-fast is cancelled: its workflow file must stay deleted and the
  // checks it owned must live inside ci-full.
  assert.ok(
    !existsSync(join(ROOT, '.github/workflows/ci.yml')),
    'ci-fast workflow (ci.yml) must stay cancelled/deleted',
  );
  assert.ok(/- name: Frontend lint/.test(ciFull), 'ci-full must carry the Frontend lint step');
  assert.ok(/- name: Frontend typecheck/.test(ciFull), 'ci-full must carry the Frontend typecheck step');
  assert.ok(/ {2}backend-gates:/.test(ciFull), 'ci-full must carry the backend-gates job');

  // The deploy run calls both checks and needs both results.
  assert.ok(
    /uses: \.\/\.github\/workflows\/ci-full\.yml/.test(workflow),
    'deploy workflow must call ci-full.yml via workflow_call',
  );
  assert.ok(
    /uses: \.\/\.github\/workflows\/documentation-integrity\.yml/.test(workflow),
    'deploy workflow must call documentation-integrity.yml via workflow_call',
  );
  assert.ok(
    /needs\.ci-full\.result == 'success'/.test(workflow) && /needs\.documentation\.result == 'success'/.test(workflow),
    'deploy must require ci-full AND Documentation success in the same run',
  );

  // The pipeline doc describes the real pipeline: push -> checks in
  // the deploy run -> deploy only after both succeed.
  assert.ok(
    /تُطلق `ci-full\.yml` \(المجموعة الكاملة\)/.test(deployDoc),
    'the pipeline doc must say a push triggers ci-full',
  );
  assert.ok(/بعد اكتمال `ci-full` بنجاح/.test(deployDoc), 'the pipeline doc must say deploy follows a green ci-full');
  assert.ok(!/تُطلق `ci\.yml`/.test(deployDoc), 'the pipeline doc must not claim a push triggers the cancelled ci-fast');
  assert.ok(!/بعد اكتمال `ci` بنجاح/.test(deployDoc), 'the pipeline doc must not claim deploy follows a green ci run');

  // The invariant entry exists exactly once (presence-pinned; the guard spec
  // owns the last-line order assertion).
  assert.equal(invariants.split('INV-AUTO-DEPLOY').length - 1, 1, 'the invariant entry must exist exactly once');
}

// DEPLOY-13: backup & watch scripts never fail silently on rclone/Drive or log eviction.
function testBackupAndWatchAlertHardening(): void {
  assert.ok(
    !/tail\s+-n\s+15\b/.test(watchScript),
    'zsystems-watch.sh must not rely on tail -n 15 (hourly log lines evict daily errors)',
  );
  for (const required of ['.last-daily-error', '.last-hourly-error', '.last-gdrive-ok', '24 hours ago']) {
    assert.ok(watchScript.includes(required), `zsystems-watch.sh must check ${required}`);
  }

  for (const required of [
    '/etc/zsystems/telegram.env',
    'send_telegram',
    'record_error',
    '.last-daily-ok',
    '.last-gdrive-ok',
    '.last-daily-error',
    '.last-hourly-error',
  ]) {
    assert.ok(backupScript.includes(required), `zsystems-backup.sh must include ${required}`);
  }
  assert.ok(
    !/WARNING:\s*rclone\b/i.test(backupScript),
    'zsystems-backup.sh must escalate rclone/Google Drive failures to ERROR, never silent WARNING',
  );
  assert.ok(
    /record_error[^\n]*Google Drive|record_error[^\n]*rclone/i.test(backupScript),
    'zsystems-backup.sh must alert via record_error when rclone/Google Drive fails',
  );

  // Ensure all deploy/scripts/*.sh stay LF-only (no CRLF breaking bash on Ubuntu).
  for (const rel of [
    'deploy/scripts/zsystems-backup.sh',
    'deploy/scripts/zsystems-restore.sh',
    'deploy/scripts/zsystems-restore-drill.sh',
    'deploy/scripts/zsystems-watch.sh',
  ] as const) {
    const rawBytes = readFileSync(join(ROOT, rel));
    assert.ok(!rawBytes.includes(0x0d), `${rel} must use LF line endings (no CR / CRLF bytes)`);
  }

  // Restore script hardening: never swallow errors, validate gzip + dump footer, support hourly.
  assert.ok(
    !/grep ERROR \|\| true/.test(restoreScript),
    'zsystems-restore.sh must not hide psql/extract errors with "| grep ERROR || true"',
  );
  assert.ok(/gzip -t/.test(restoreScript), 'zsystems-restore.sh must verify gzip -t before restoring');
  assert.ok(
    /PostgreSQL database dump complete/.test(restoreScript),
    'zsystems-restore.sh must verify the pg_dump completion footer before restoring',
  );
  assert.ok(
    /\*\.sql\.gz\.enc\)/.test(restoreScript),
    'zsystems-restore.sh must support restoring encrypted hourly backups (*.sql.gz.enc)',
  );

  // Syntax-check all deploy scripts with `bash -n` whenever a real bash binary is available
  // (always runs on Linux CI runners and locally when Git Bash / bash is on PATH).
  const bashProbe = spawnSync('bash', ['-n'], { input: 'echo ok\n', encoding: 'utf8' });
  if (bashProbe.status === 0) {
    for (const [name, content] of [
      ['deploy/scripts/zsystems-backup.sh', backupScript],
      ['deploy/scripts/zsystems-restore.sh', restoreScript],
      ['deploy/scripts/zsystems-restore-drill.sh', drillScript],
      ['deploy/scripts/zsystems-watch.sh', watchScript],
    ] as const) {
      const check = spawnSync('bash', ['-n'], { input: content, encoding: 'utf8' });
      assert.equal(check.status, 0, `${name} failed bash -n syntax check:\n${check.stderr || check.stdout}`);
    }
  }
}

// Core Pack 1 Axis 4: main runs are never cancelled in progress, and an
// empty (docs-only) ci-full success never deploys. Before this, both CI
// workflows cancelled superseded main runs outright, and a docs-only push
// produced a green ci-full (both sides path-skipped) that triggered a
// production deploy of unchanged, unproven-by-that-run code. Since the
// deploy-gate restructure the substantive proof travels as workflow_call
// outputs (backend_proven/frontend_proven, set only by a summary job that
// actually succeeded) and the deploy job requires one of them.
function testMainNeverCancelledAndNoEmptyDeploy(): void {
  assert.ok(
    /group: ci-full-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}/.test(ciFull),
    'ci-full concurrency must be caller-scoped per ref, so the deploy gate and the APK publish gate never supersede each other',
  );
  assert.ok(
    /cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}/.test(ciFull),
    'ci-full must never cancel an in-progress main run; only branch/PR runs may cancel',
  );
  assert.ok(!/cancel-in-progress: true/.test(ciFull), 'ci-full must not cancel in-progress runs unconditionally');
  assert.ok(
    /group: documentation-integrity-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}/.test(documentation),
    'Documentation integrity concurrency must be caller-scoped per ref, so an APK-gate run cannot cancel the deploy gate check',
  );
  assert.ok(/cancel-in-progress: false/.test(workflow), 'deploy itself must still never cancel mid-swap');

  // Substantive proof: summary jobs expose proven outputs, the
  // workflow_call surface forwards them, and deploy requires one.
  for (const side of ['backend', 'frontend']) {
    assert.ok(
      new RegExp(`${side}_proven:[\\s\\S]*?value: \\$\\{\\{ jobs\\.${side}\\.outputs\\.proven \\}\\}`).test(ciFull),
      `ci-full workflow_call must forward jobs.${side}.outputs.proven as ${side}_proven`,
    );
    assert.ok(
      workflow.includes(`needs.ci-full.outputs.${side}_proven == 'true'`),
      `deploy must require ${side}_proven (or the other side) before deploying`,
    );
  }
  assert.equal(
    (ciFull.match(/- id: proven\n\s+run: echo "value=true" >> "\$GITHUB_OUTPUT"/g) || []).length,
    2,
    'exactly the two summary jobs may set the proven output, after their summary gate passed',
  );

  // Path classification (scripts/ci-changes.mjs, the real classify()):
  // deploy/ and scripts/ changes force BOTH substantive sides, so an
  // infra-only push can never ride an empty success into production;
  // docs-only forces neither (and the gate above refuses its deploy).
  const probe = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { classify } from './scripts/ci-changes.mjs';
       const cases = {
         deployScript: classify(['deploy/scripts/zsystems-backup.sh']),
         rootScript: classify(['scripts/ci-changes.mjs']),
         workflow: classify(['.github/workflows/ci-full.yml']),
         docsOnly: classify(['docs/DEPLOYMENT_PIPELINE.md', 'README.md']),
       };
       console.log(JSON.stringify(cases));`,
    ],
    { cwd: ROOT, encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(probe.status, 0, `ci-changes classify probe must run: ${probe.stderr}`);
  const cases = JSON.parse(probe.stdout.trim()) as Record<string, { backend: boolean; frontend: boolean }>;
  assert.deepEqual(cases.deployScript, { backend: true, frontend: true }, 'deploy/** must force both sides');
  assert.deepEqual(cases.rootScript, { backend: true, frontend: true }, 'scripts/** must force both sides');
  assert.deepEqual(cases.workflow, { backend: true, frontend: true }, 'workflow changes must force both sides');
  assert.deepEqual(cases.docsOnly, { backend: false, frontend: false }, 'docs-only must force neither side');
}

// Deploy gate ordering (2026-12-27, owner order): the deploy job must
// stay structurally bound to ci-full + Documentation integrity success
// in the SAME run. Before this, deploy was a separate workflow_run run:
// its job started while checks for a newer SHA were still running and
// only its first step waited on an API gate — on screen, deploy ran in
// parallel with the checks. Now deploy-oracle.yml triggers on push to
// main, calls both checks via workflow_call, and the deploy job needs
// both. This test parses the workflow structure (not just substrings):
// if anyone removes a needs entry, a workflow_call, or the success
// conditions, or re-adds a parallel trigger, it fails.
function testDeployNeedsChecksGate(): void {
  // Job blocks at two-space indent under `jobs:`.
  const jobsAt = workflow.indexOf('\njobs:\n');
  assert.ok(jobsAt > -1, 'deploy workflow must define jobs');
  const jobBlocks = new Map<string, string>();
  const jobRe = /^ {2}([a-zA-Z0-9_-]+):\n/gm;
  const starts: Array<{ id: string; at: number }> = [];
  for (const match of workflow.slice(jobsAt).matchAll(jobRe)) {
    starts.push({ id: match[1], at: jobsAt + (match.index ?? 0) });
  }
  starts.forEach((job, i) => {
    jobBlocks.set(job.id, workflow.slice(job.at, starts[i + 1]?.at ?? workflow.length));
  });
  assert.deepEqual(
    [...jobBlocks.keys()],
    ['ci-full', 'documentation', 'deploy'],
    'deploy workflow jobs must be exactly the two checks and the deploy job',
  );

  // Both checks are reusable-workflow calls, skipped only by the
  // explicit emergency direct dispatch.
  assert.ok(
    /uses: \.\/\.github\/workflows\/ci-full\.yml/.test(jobBlocks.get('ci-full') ?? ''),
    'ci-full job must call ci-full.yml via workflow_call',
  );
  assert.ok(
    /uses: \.\/\.github\/workflows\/documentation-integrity\.yml/.test(jobBlocks.get('documentation') ?? ''),
    'documentation job must call documentation-integrity.yml via workflow_call',
  );
  for (const check of ['ci-full', 'documentation']) {
    assert.ok(
      (jobBlocks.get(check) ?? '').includes(
        "if: ${{ !(github.event_name == 'workflow_dispatch' && inputs.deploy_directly) }}",
      ),
      `${check} may be skipped only by an explicit deploy_directly dispatch`,
    );
  }

  // The deploy job needs BOTH checks and, on the normal path, requires
  // both successes plus a substantive ci-full proof on main.
  const deploy = jobBlocks.get('deploy') ?? '';
  assert.ok(/needs: \[ci-full, documentation\]/.test(deploy), 'deploy job must need ci-full and documentation');
  for (const required of [
    "needs.ci-full.result == 'success'",
    "needs.documentation.result == 'success'",
    "needs.ci-full.outputs.backend_proven == 'true'",
    "needs.ci-full.outputs.frontend_proven == 'true'",
    "github.ref == 'refs/heads/main'",
  ]) {
    assert.ok(deploy.includes(required), `deploy job condition must include ${required}`);
  }
  // The only bypass is the explicit boolean dispatch input, and it is
  // fenced by the recorded-reason + main validation step.
  assert.ok(
    /deploy_directly:\n\s+description:[^\n]*\n\s+type: boolean/.test(workflow),
    'workflow_dispatch must expose the boolean deploy_directly input',
  );
  assert.ok(
    /deploy_reason:\n\s+description:[^\n]*\n\s+type: string/.test(workflow),
    'workflow_dispatch must expose the string deploy_reason input',
  );
  assert.ok(
    deploy.includes('Direct deploy requires a recorded reason') &&
      deploy.includes('Direct deploy is allowed from main only'),
    'a direct deploy must fail closed without a reason or off main',
  );
  // No parallel entry points remain: no workflow_run trigger, and the
  // checks keep no push trigger that would duplicate the called run.
  assert.ok(!/workflow_run:/.test(workflow), 'deploy must not return to a parallel workflow_run trigger');
  assert.ok(/workflow_call:/.test(ciFull) && !/^ {2}push:/m.test(ciFull), 'ci-full: workflow_call, no push');
  assert.ok(
    /workflow_call:/.test(documentation) && !/^ {2}push:/m.test(documentation),
    'Documentation integrity: workflow_call, no push',
  );
  // Deploy serialisation + exact-SHA pinning stay in the deploy job.
  assert.ok(
    /concurrency:\n\s+group: deploy-oracle-saas\n\s+cancel-in-progress: false/.test(deploy),
    'deploy job must serialise deploys with cancel-in-progress: false',
  );
  assert.ok(/DEPLOY_SHA: \$\{\{ github\.sha \}\}/.test(deploy), 'deploy must pin github.sha');
}

// Deploy #617: pre-swap failures must name their stage, and env files must
// be parsed the way the app parses them. The remote script died silently
// under set -e (old build still serving, log naming no cause): sourcing
// migrator.env as shell breaks on dotenv spacing and keeps CR inside CRLF
// values, the sed env scrape disagreed with dotenv (export prefix, spacing,
// inline comments), and the hourly-backup find pipeline killed the deploy
// under pipefail when the backup dir was missing/unreadable.
function testDeployStageDiagnosticsAndEnvParsing(): void {
  const remote = remoteScript();
  assert.ok(
    /DEPLOY_STAGE="0-init"/.test(remote) && /stage\(\) \{ DEPLOY_STAGE="\$1"/.test(remote),
    'remote script must track the current deploy stage',
  );
  assert.ok(
    /trap '[^']*deploy failed at stage=\$DEPLOY_STAGE line=\$LINENO rc=\$rc command=\$BASH_COMMAND[^']*' ERR/.test(
      remote,
    ),
    'an ERR trap must name stage, line, rc and command of any unguarded set -e death',
  );
  const swapAt = remote.indexOf('stage "6-swap"');
  assert.ok(swapAt > -1, 'swap stage marker must exist');
  for (const marker of [
    '1-source-update',
    '2-backend-dependencies',
    '3-unpack-release',
    '4-pre-migration-backup',
    '4b-env-parse',
    '4b-db-roles',
    '4b-migration-list',
    '4b-backup-locate',
    '5-migrations',
  ]) {
    const at = remote.indexOf(`stage "${marker}"`);
    assert.ok(at > -1 && at < swapAt, `pre-swap stage marker ${marker} must run before the swap`);
  }
  // Env parsing is dotenv (the app/migration-runner parser), never shell
  // sourcing of migrator.env.
  assert.ok(
    !/^\s*\.\s+\/etc\/zsystems\/migrator\.env/m.test(remote),
    'migrator.env must never be sourced as shell (dotenv spacing/CRLF/$ in passwords)',
  );
  assert.ok(
    /env_value_from\(\) \{[\s\S]*?require\('dotenv'\)\.parse/.test(remote),
    'env values must be read through dotenv parse, matching the migration runner',
  );
  assert.ok(
    /env_value_from \/etc\/zsystems\/migrator\.env MIGRATION_DATABASE_USER/.test(remote),
    'migrator credentials must be loaded through the dotenv parser',
  );
  // The backup-locate find pipeline must not kill the deploy silently
  // under pipefail; the explicit empty check names the failure.
  assert.ok(
    /find \/var\/backups\/zsystems[^\n]*\| sort -nr > "\$HOURLY_BACKUP_LIST" \|\| true/.test(remote),
    'hourly-backup find pipeline must be guarded against pipefail silent death',
  );
  assert.ok(
    /::error::No readable hourly backup from step 4/.test(remote),
    'a missing hourly backup must fail with a named error',
  );
  assert.ok(
    /::error::\/etc\/zsystems\/backup-passphrase is missing or empty/.test(remote),
    'a missing backup passphrase must fail with a named error, not a bare test',
  );
  assert.ok(
    /server node=/.test(remote) && /::error::npm ci failed at stage 2/.test(remote),
    'npm ci must log server node/npm versions and fail with a named error',
  );
  // Retention cleanup in the backup script must never fail the backup
  // (and with it the pre-migration deploy step).
  assert.ok(
    !/find "\$BACKUP_DIR"[^\n]*-delete\s*$/m.test(backupScript),
    'backup retention find -delete must be guarded with a warning fallback',
  );
}

// INV-DEPLOY-PARTIAL-DB-ROLES: app switched to zs_app with the migrator
// not configured - empty, zs_app, postgres, an unknown name, or
// zs_migrator without a password (Deploys #619/#620:
// app_configured=1 migrator_configured=0; empty-only gating let the
// non-empty invalid states fall through to generic partial handling).
// Failure annotations embed the captured stderr tail, so the cause is
// visible in the annotation itself, not only in the full log.
// must not let migration:list/run fall back to zs_app - it has no CREATE
// on schema public and does not own the tables, so list died with empty
// stdout and run could never apply DDL. Deploy auto-provisions
// zs_migrator through the admin connection, persists the generated
// credential mode 600, applies roles/ownership, and proves BOTH
// credentials before the pre-deploy migration list; the verified marker
// is written only for a persisted credential. db-roles.sql re-grants the
// Kysely bookkeeping tables explicitly and default-privileges future
// superuser-created tables to the migrator, without granting zs_app DDL.
function testPartialDbRolesAutoProvisionMigrator(): void {
  const remote = remoteScript();
  const autoAt = remote.indexOf('auto-provisioning zs_app + zs_migrator via the admin connection');
  const listAt = remote.indexOf('npm run --silent migration:list');
  assert.ok(autoAt > -1 && listAt > -1 && autoAt < listAt, 'migrator auto-provisioning must precede migration:list');
  assert.ok(
    remote.includes(
      'DB roles only partially configured (app_configured=$APP_CONFIGURED migrator_configured=$MIGRATOR_CONFIGURED',
    ),
    'auto-provisioning handles every partial state (1/0, 0/1, 0/0), never only app=zs_app',
  );
  assert.ok(
    /if \[ "\$MIGRATION_DB_USER" = "zs_migrator" \] && \[ -n "\$MIGRATION_DB_PASSWORD_SET" \]; then[\s\S]*?MIGRATOR_CONFIGURED=1/.test(
      remote,
    ),
    'only zs_migrator with a password counts as a configured migrator; any other name is partial',
  );
  assert.ok(
    !/\[ -z "\$MIGRATION_DB_USER" \]; then/.test(remote),
    'auto-provisioning must never gate on an empty migrator user alone (Deploy #620 fell through)',
  );
  // The annotation itself carries the stderr: admin-connection failure
  // is captured (never swallowed to /dev/null), apply/verify output is
  // captured and its tail embedded in the ::error:: line, and both
  // migration:list refusals embed stderr+stdout tails.
  assert.ok(
    /admin_err="\$\(sudo -n docker exec zsystems-postgres psql[^\n]*2>&1 >\/dev\/null\)"/.test(remote) &&
      !/SELECT 1' > \/dev\/null 2>&1/.test(remote),
    'admin docker failure stderr must be captured and named, never swallowed silently',
  );
  for (const needle of [
    'annotation_tail() {',
    'print_redacted_log() {',
    "grep -vE 'decode\\(|ALTER ROLE|PASSWORD'",
    'auto-provisioning zs_app/zs_migrator failed: $(annotation_tail "$AUTO_PROVISION_LOG")',
    'do not verify after auto-provisioning: $(annotation_tail "$AUTO_PROVISION_LOG")',
    'migration:list output (last 40 lines, redacted): $(annotation_tail "$PRE_MIGRATIONS_FILE")',
    '::error::Pre-deploy migration list is empty',
    "migrator_user='${MIGRATION_DB_USER:-<unset>}'",
  ]) {
    assert.ok(remote.includes(needle), `stderr-in-annotation must include: ${needle}`);
  }
  assert.ok(
    !remote.includes('cat "$AUTO_PROVISION_LOG"'),
    'auto-provision log must be printed redacted, never raw (password-bearing error context)',
  );
  assert.equal(
    (remote.match(/migration:list output \(last 40 lines, redacted\): \$\(annotation_tail/g) || []).length,
    2,
    'both migration:list refusals (failed and empty) embed the combined-output tail in the annotation',
  );
  for (const needle of [
    'openssl rand -hex 24',
    'backup_and_rewrite_zs_env() {',
    'Backed up zs env file to $backup before role provisioning',
    'sudo -n tee /etc/zsystems/migrator.env',
    'sudo -n chmod 600 /etc/zsystems/migrator.env',
    'auto-provisioning zs_app/zs_migrator failed',
    'print_redacted_tail40() {',
    'migration:list > "$PRE_MIGRATIONS_FILE" 2>&1',
    'ENV_REPAIR_KEYS',
    'apply_env_repairs() {',
    'ZS_ENV_SESSION_CSRF_SECRET="$(openssl rand -hex 32)"',
    'missing CLOUD_SAAS production keys that cannot be derived safely',
    'DB roles verified: app=zs_app, migrator=zs_migrator (auto-provisioned',
  ]) {
    assert.ok(remote.includes(needle), `partial DB-role auto-provisioning must include: ${needle}`);
  }
  const autoBlock = remote.slice(autoAt, listAt);
  assert.ok(
    /apply_db_roles_from_env/.test(autoBlock) &&
      /verify_db_credential app/.test(autoBlock) &&
      /verify_db_credential migrator/.test(autoBlock),
    'auto-provisioning must apply roles and prove both credentials, never weaken the proof',
  );
  assert.ok(
    /backup_and_rewrite_zs_env[\s\S]*?require-db-roles/.test(autoBlock),
    'verified marker only after credentials are persisted in the explicit zs .env (backup first)',
  );
  const roles = read('deploy/scripts/db-roles.sql');
  for (const needle of [
    "to_regclass('public.kysely_migration')",
    'GRANT ALL ON TABLE public.kysely_migration TO zs_migrator',
    'GRANT SELECT ON TABLE public.kysely_migration TO zs_app',
    "to_regclass('public.kysely_migration_lock')",
    'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO zs_migrator',
    'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO zs_migrator',
  ]) {
    assert.ok(roles.includes(needle), `db-roles.sql must include: ${needle}`);
  }
  assert.ok(
    !/GRANT CREATE ON SCHEMA public TO zs_app/.test(roles),
    'zs_app must never gain CREATE/DDL to make migrations work',
  );
  assert.equal(
    (invariants.match(/INV-DEPLOY-PARTIAL-DB-ROLES/g) || []).length,
    1,
    'the partial DB-role invariant must appear exactly once in ARCHITECTURE_INVARIANTS.md',
  );
}

// Van APK publish gate (2027-01-01, owner order): the live download
// URL is production. Before this, a push to main touching
// frontend/android/** built a debug-signed APK in one ungated job and
// published it straight to the server downloads dir — racing ci-full
// + Documentation on the same SHA, able to succeed while they were
// red, with a fixed versionCode Android could not see as an update.
// The gate mirrors the deploy gate: both checks as reusable
// workflows in the same run, publish needs them plus the build, only
// a keystore-signed release may publish, missing signing secrets
// fail loudly by name before anything is built, a manual debug build
// is artifact-only, and the only bypass is publish_directly + a
// recorded reason on main (signing is never bypassed).
function testVanApkPublishGate(): void {
  const jobsAt = apkWorkflow.indexOf('\njobs:\n');
  assert.ok(jobsAt > -1, 'APK workflow must define jobs');
  const jobBlocks = new Map<string, string>();
  const jobRe = /^ {2}([a-zA-Z0-9_-]+):\n/gm;
  const starts: Array<{ id: string; at: number }> = [];
  for (const match of apkWorkflow.slice(jobsAt).matchAll(jobRe)) {
    starts.push({ id: match[1], at: jobsAt + (match.index ?? 0) });
  }
  starts.forEach((job, i) => {
    jobBlocks.set(job.id, apkWorkflow.slice(job.at, starts[i + 1]?.at ?? apkWorkflow.length));
  });
  assert.deepEqual(
    [...jobBlocks.keys()],
    ['ci-full', 'documentation', 'build-apk', 'publish-apk'],
    'APK workflow jobs must be exactly the two checks, the build job and the publish job',
  );
  assert.ok(
    /uses: \.\/\.github\/workflows\/ci-full\.yml/.test(jobBlocks.get('ci-full') ?? ''),
    'APK ci-full job must call ci-full.yml via workflow_call',
  );
  assert.ok(
    /uses: \.\/\.github\/workflows\/documentation-integrity\.yml/.test(jobBlocks.get('documentation') ?? ''),
    'APK documentation job must call documentation-integrity.yml via workflow_call',
  );
  for (const check of ['ci-full', 'documentation']) {
    assert.ok(
      (jobBlocks.get(check) ?? '').includes(
        "if: ${{ !(github.event_name == 'workflow_dispatch' && (inputs.publish_directly || inputs.build_type == 'debug')) }}",
      ),
      `${check} may be skipped only by a direct-publish or debug-artifact dispatch`,
    );
  }

  const publish = jobBlocks.get('publish-apk') ?? '';
  assert.ok(
    /needs: \[ci-full, documentation, build-apk\]/.test(publish),
    'publish-apk must need ci-full, documentation and build-apk',
  );
  for (const required of [
    "needs.build-apk.result == 'success'",
    "needs.ci-full.result == 'success'",
    "needs.documentation.result == 'success'",
    "needs.ci-full.outputs.backend_proven == 'true'",
    "needs.ci-full.outputs.frontend_proven == 'true'",
    "github.ref == 'refs/heads/main'",
    "(inputs.build_type || 'release') == 'release'",
  ]) {
    assert.ok(publish.includes(required), `publish-apk condition must include ${required}`);
  }
  assert.ok(
    /publish_directly:\n\s+description:[^\n]*\n\s+type: boolean/.test(apkWorkflow),
    'workflow_dispatch must expose the boolean publish_directly input',
  );
  assert.ok(
    /publish_reason:\n\s+description:[^\n]*\n\s+type: string/.test(apkWorkflow),
    'workflow_dispatch must expose the string publish_reason input',
  );
  assert.ok(
    publish.includes('Direct publish requires a recorded reason') &&
      publish.includes('Direct publish is allowed from main only'),
    'a direct publish must fail closed without a reason or off main',
  );
  assert.ok(
    /concurrency:\n\s+group: publish-van-rep-apk\n\s+cancel-in-progress: false/.test(publish),
    'publish-apk must serialise publishes with cancel-in-progress: false',
  );
  // Whole runs serialise per ref and are never cancelled in flight:
  // a workflow-level cancel could land mid-publish, and parallel
  // runs could publish out of order (older run overwriting the live
  // APK with a lower versionCode).
  assert.ok(
    /concurrency:\n\s+group: build-van-rep-apk-\$\{\{ github\.ref \}\}\n\s+cancel-in-progress: false/.test(
      apkWorkflow.slice(0, jobsAt),
    ),
    'APK workflow must serialise whole runs per ref with cancel-in-progress: false',
  );
  assert.ok(
    !apkWorkflow.includes('cancel-in-progress: true'),
    'no APK workflow or job concurrency may cancel a run in progress',
  );
  // The server publish step lives ONLY in the gated publish job.
  assert.ok(
    publish.includes('/var/www/zsystems/downloads/zsystems-van-rep.apk'),
    'publish-apk must own the live download URL publish step',
  );
  assert.ok(
    !(jobBlocks.get('build-apk') ?? '').includes('/var/www/zsystems/downloads'),
    'build-apk must never publish to the live downloads dir directly',
  );

  // Signing fails closed by name before building; debug never
  // publishes and the push default is release, never debug.
  const build = jobBlocks.get('build-apk') ?? '';
  for (const secretName of [
    'VAN_REP_KEYSTORE_BASE64',
    'VAN_REP_KEYSTORE_PASSWORD',
    'VAN_REP_KEY_ALIAS',
    'VAN_REP_KEY_PASSWORD',
  ]) {
    assert.ok(build.includes(secretName), `build-apk must require signing secret ${secretName} by name`);
  }
  assert.ok(
    build.includes('Refusing to build/publish the van rep APK'),
    'missing signing secrets must fail loudly with the refusal message',
  );
  assert.ok(
    /default: 'release'/.test(apkWorkflow) && !apkWorkflow.includes('BUILD_TYPE="debug"'),
    'the default build type must be release; a push must never fall back to debug',
  );
  assert.ok(
    build.includes('Debug APK built as a test artifact only'),
    'a manual debug build must state it was not published',
  );
  // A manual signed release from a non-main ref must say loudly
  // that it was not published (publish-apk is main-only), never
  // skip silently.
  assert.ok(
    build.includes('Release build not published (non-main ref)') &&
      build.includes(
        "github.event_name == 'workflow_dispatch' && (inputs.build_type || 'release') == 'release' && github.ref != 'refs/heads/main'",
      ) &&
      build.includes('Signed release APK built as an artifact only. It was NOT published') &&
      build.includes('publishing is main-only'),
    'a manual release dispatch off main must warn it was not published because publishing is main-only',
  );

  // Monotonic versionCode above the old fixed 3, wired through CI
  // into Gradle; the local default stays the historical value.
  assert.ok(
    apkWorkflow.includes('VERSION_CODE=$((1000 + GITHUB_RUN_NUMBER))') &&
      apkWorkflow.includes('-PVAN_REP_VERSION_CODE="$VERSION_CODE"'),
    'CI must pass a monotonic 1000+run_number versionCode to Gradle',
  );
  assert.ok(
    androidBuildGradle.includes('project.findProperty("VAN_REP_VERSION_CODE")'),
    'build.gradle must read the CI versionCode property',
  );
  assert.ok(
    !/^\s*versionCode 3\s*$/m.test(androidBuildGradle),
    'build.gradle must not hardcode the fixed versionCode 3 anymore',
  );

  assert.equal(
    (invariants.match(/INV-VAN-APK-PUBLISH-GATE/g) || []).length,
    1,
    'the APK publish-gate invariant must appear exactly once in ARCHITECTURE_INVARIANTS.md',
  );
}

function run(): void {
  testNoBuildOnServer();
  testNoLiveDistDeletion();
  testMigrationOrderAndRollback();
  testMigrationAutoRevert();
  testDeploysTestedCommit();
  testBackupScript();
  testNoCommittedParUrl();
  testHourlyBackupMode();
  testRestoreDrill();
  testSentryFrontendBuildEnv();
  testTelegramAlertsCheck();
  testAutoDeploy();
  testBackupAndWatchAlertHardening();
  testMainNeverCancelledAndNoEmptyDeploy();
  testDeployNeedsChecksGate();
  testDeployStageDiagnosticsAndEnvParsing();
  testPartialDbRolesAutoProvisionMigrator();
  testVanApkPublishGate();
  console.log('deploy-pipeline.spec: all deploy and backup invariants hold (DEPLOY-1..DEPLOY-13 + Core Pack 1 Axis 4)');
}

try {
  run();
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(1);
}

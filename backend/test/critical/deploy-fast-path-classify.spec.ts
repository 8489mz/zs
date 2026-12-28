/*
DEPLOY-14: classification of backend/package.json changes.
A scripts-only change (e.g. a new test:critical:serial line)
must not force a backend restart when dist is identical;
any other package.json difference, a lockfile or releases/
change, or corrupt JSON on either side stays restart.
Drives the REAL fast-path.sh classify with a real git repo.
*/
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..', '..');
const sh = (cmd: string, cwd: string, env: NodeJS.ProcessEnv = {}) =>
  spawnSync('bash', ['-c', cmd], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60000 });
function write(path: string, body: string, exec = false): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
  if (exec) chmodSync(path, 0o755);
}

const PKG = (over: Record<string, unknown> = {}) =>
  JSON.stringify(
    {
      name: 'backend',
      version: '1.0.0',
      scripts: { start: 'node dist/main.js', 'test:critical:serial': 'a.spec.ts' },
      dependencies: { pg: '8.0.0' },
      engines: { node: '>=20' },
      ...over,
    },
    null,
    2,
  );

interface World {
  dir: string;
  target: string;
  stage: string;
  prevSha: string;
  newSha: string;
}
function makeWorld(mutate: (target: string) => void, prevPkg?: string): World {
  const dir = mkdtempSync(join(tmpdir(), 'zs-classify-'));
  const target = join(dir, 'app');
  const stage = join(dir, 'stage');
  write(join(target, 'backend/dist/main.js'), 'live-backend');
  write(join(stage, 'backend/dist/main.js'), 'live-backend');
  write(join(target, 'frontend/dist/index.html'), 'old-index');
  write(join(stage, 'frontend/dist/index.html'), 'new-index');
  write(join(target, 'backend/.env'), 'DATABASE_USER=zs_app\nDATABASE_HOST=127.0.0.1\nDATABASE_NAME=zsystems_db\n');
  write(join(dir, 'migrator.env'), 'MIGRATION_DATABASE_USER=zs_migrator\nMIGRATION_DATABASE_PASSWORD=secret-pass\n');
  write(join(dir, 'require-db-roles'), 'verified 2026-12-27\n');
  write(
    join(target, 'backend/node_modules/dotenv/index.js'),
    'exports.parse=(b)=>{const o={};for(const l of b.toString().split(/\\n/)){const m=l.match(/^([^=]+)=(.*)$/);if(m)o[m[1].trim()]=m[2].trim();}return o;};',
  );
  write(
    join(target, 'backend/node_modules/pg/index.js'),
    'class Client{async connect(){}async end(){}async query(){return{rows:[{n:2}]};}}exports.Client=Client;',
  );
  write(join(dir, 'bin/npm'), `#!/usr/bin/env bash\ncat "$FAKE_LIST_FILE"\n`, true);
  write(join(dir, 'list.txt'), 'a: applied\nb: applied\n');
  write(join(target, 'releases/v1.txt'), 'v1');
  write(join(target, 'backend/package.json'), prevPkg ?? PKG());
  write(join(target, 'backend/package-lock.json'), '{"lockfileVersion":3}');
  const git = (cmd: string) => sh(`git -C ${target} ${cmd}`, dir);
  sh(`git init -q ${target}`, dir);
  git('config user.email t@t.t');
  git('config user.name t');
  git('add -A');
  git('commit -qm prev');
  const prevSha = git('rev-parse HEAD').stdout.trim();
  mutate(target);
  write(join(target, 'frontend-note.txt'), 'x');
  git('add -A');
  git('commit -qm new');
  const newSha = git('rev-parse HEAD').stdout.trim();
  const envHash = sh(`sha256sum ${target}/backend/.env | cut -d' ' -f1`, dir).stdout.trim();
  writeFileSync(
    join(dir, '.release-state'),
    `current_sha=${prevSha}\nlast_path=restart\nbackend_sha=${prevSha}\nbackend_had_migration=0\nbackend_lockfile_changed=0\nfrontend_prev_valid=true\nbackend_prev_valid=true\nrolled_back=false\nenv_sha256=${envHash}\n`,
  );
  return { dir, target, stage, prevSha, newSha };
}
function classify(w: World): string {
  const script = `
set -uo pipefail
TARGET_DIR=${w.target}; STAGE_DIR=${w.stage}; DEPLOY_SHA=${w.newSha}
RELEASE_TGZ=${w.dir}/release.tgz; PREFLIGHT_PORT=3100; PREFLIGHT_PID=""
BACKEND_PM2_NAME=zsystems-backend
export PATH=${w.dir}/bin:$PATH
export ZS_RELEASE_STATE_FILE=${w.dir}/.release-state
export ZS_REQUIRE_DB_ROLES_FILE=${w.dir}/require-db-roles
export ZS_MIGRATOR_ENV_FILE=${w.dir}/migrator.env
export FAKE_LIST_FILE=${w.dir}/list.txt
check_health() { return 0; }
clear_stale_preflight_port() { return 0; }
wait_preflight_port_free() { return 0; }
stop_preflight() { return 0; }
. ${ROOT}/scripts/deploy/deploy-common.sh
. ${ROOT}/scripts/deploy/retain-assets.sh
. ${ROOT}/scripts/deploy/fast-path.sh
zs_classify_deploy; echo "PATH=$ZS_DEPLOY_PATH"`;
  const r = sh(script, w.dir, { ZS_DEPLOY_FAST_PATH: '1', ZS_APPLY_NGINX: '0' });
  const m = r.stdout.match(/PATH=(\S+)/);
  assert.ok(m, `classify produced a path: ${r.stdout} ${r.stderr}`);
  return m[1];
}

function main(): void {
  const cases: Array<[string, (t: string) => void, string, string?]> = [
    [
      'scripts-only change = frontend-only',
      (t) =>
        write(
          join(t, 'backend/package.json'),
          PKG({ scripts: { start: 'node dist/main.js', 'test:critical:serial': 'a.spec.ts b.spec.ts' } }),
        ),
      'frontend-only',
    ],
    [
      'scripts key removed = frontend-only',
      (t) => write(join(t, 'backend/package.json'), PKG({ scripts: undefined })),
      'frontend-only',
    ],
    ['version change = restart', (t) => write(join(t, 'backend/package.json'), PKG({ version: '1.0.1' })), 'restart'],
    [
      'dependency change = restart',
      (t) => write(join(t, 'backend/package.json'), PKG({ dependencies: { pg: '8.1.0' } })),
      'restart',
    ],
    [
      'engines change = restart',
      (t) => write(join(t, 'backend/package.json'), PKG({ engines: { node: '>=22' } })),
      'restart',
    ],
    [
      'overrides added = restart',
      (t) => write(join(t, 'backend/package.json'), PKG({ overrides: { pg: '8.0.0' } })),
      'restart',
    ],
    [
      'lockfile change = restart',
      (t) => write(join(t, 'backend/package-lock.json'), '{"lockfileVersion":3,"x":1}'),
      'restart',
    ],
    ['releases/ change = restart', (t) => write(join(t, 'releases/v1.txt'), 'v2'), 'restart'],
    // Corrupt PREVIOUS package.json: parse failure = restart.
    // (Corrupt new one fails the read-only gate earlier and
    // classifies maintenance, which is stricter still.)
    [
      'corrupt previous package.json = restart',
      (t) => write(join(t, 'backend/package.json'), PKG()),
      'restart',
      '{broken',
    ],
    [
      'scripts + version change = restart',
      (t) =>
        write(
          join(t, 'backend/package.json'),
          PKG({ version: '2.0.0', scripts: { start: 'node dist/main.js', extra: 'x' } }),
        ),
      'restart',
    ],
  ];
  for (const [name, mutate, expected, prevPkg] of cases) {
    const got = classify(makeWorld(mutate, prevPkg));
    assert.equal(got, expected, `${name}: got ${got}`);
    console.log(`ok - ${name}`);
  }
  console.log('deploy-fast-path-classify spec passed');
}
main();

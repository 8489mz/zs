#!/usr/bin/env node
/**
 * pre-push.mjs — local affected-checks runner: catch in minutes what
 * ci-fast/ci-full would catch after the push, without running the
 * whole suite for every change.
 *
 * What it does:
 *   1. Finds the changed files: diff against the merge-base with
 *      origin/main (committed + staged + unstaged + untracked), or
 *      --base <ref>, or an explicit --files a,b,c list.
 *   2. Classifies sides with the same classify() as CI
 *      (scripts/ci-changes.mjs): backend/**, frontend/**, docs-only
 *      neither, everything else both (fail-closed).
 *   3. Backend: selects affected specs from critical-specs.json +
 *      infra-specs.json — changed spec files themselves, name
 *      heuristics from changed backend/src paths (module segment and
 *      filename tokens matched against spec names), and ALWAYS the
 *      guard/boundary/architecture specs. Fail-closed escalations:
 *      runner/list/package/tsconfig changes select the full lists;
 *      pins/invariants changes select every spec importing
 *      backend/test/pins.ts; a backend/src change whose heuristics
 *      match nothing selects the full critical list. Selected specs
 *      run through backend/scripts/run-critical.mjs (same harness,
 *      same per-spec isolation as CI).
 *   4. Frontend: `vitest related` on the changed frontend files;
 *      config/package changes escalate to the full sharded suite.
 *   5. Cheap gates, per affected side: pins consistency (guard tail
 *      == last invariants entry, exactly once), project maps check,
 *      backend typecheck, frontend typecheck, eslint on changed
 *      frontend files (CI runs the full lint), prettier --check on
 *      changed backend files, frontend qa guards.
 *
 * --full: everything, sharded the way ci-full shards it (backend 4
 * run-critical shards in parallel processes, frontend vitest
 * --shard=1/4..4/4). Local memory clamps backend workers; CI remains
 * the proof, this is the early warning.
 * --dry-run: print the plan (changed files, sides, selected specs
 * with reasons, checks) and run nothing but the instant pins check.
 *
 * Usage: npm run pre-push [-- --full|--dry-run|--base <ref>|--files a,b]
 *        node scripts/pre-push.mjs [--skip-backend|--skip-frontend]
 * Exit code: 0 only if every selected check passed.
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify } from './ci-changes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BACKEND = path.join(ROOT, 'backend');
const FRONTEND = path.join(ROOT, 'frontend');

const ALWAYS_BACKEND_SPECS = [
  'test/critical/architecture-guard.spec.ts',
  'test/critical/module-boundary.spec.ts',
  'test/critical/file-size-cap-guard.spec.ts',
  'test/infra/critical-route-guards.spec.ts',
];
const WORKFLOW_SPECS = [
  'test/critical/deploy-pipeline.spec.ts',
  'test/critical/phase1-eval-p1-frontend-lint.spec.ts',
  'test/critical/architecture-guard.spec.ts',
];
const FULL_BACKEND_TRIGGERS = [
  'backend/package.json',
  'backend/package-lock.json',
  'backend/scripts/run-critical.mjs',
  'backend/scripts/critical-specs.json',
  'backend/scripts/infra-specs.json',
];
const GENERIC_TOKENS = new Set([
  'src', 'modules', 'module', 'service', 'controller', 'dto', 'entity',
  'index', 'common', 'shared', 'utils', 'util', 'helper', 'helpers',
  'types', 'type', 'config', 'spec', 'test', 'backend', 'frontend',
  'features', 'components', 'pages', 'lib', 'app', 'main', 'guard',
  'guards', 'interceptor', 'pipe', 'filter', 'middleware', 'engine',
]);

function parseArgs(argv) {
  const args = { full: false, dryRun: false, base: null, files: null, skipBackend: false, skipFrontend: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--full') args.full = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--base') args.base = argv[++i];
    else if (a === '--files') args.files = (argv[++i] || '').split(',').map((f) => f.trim()).filter(Boolean);
    else if (a === '--skip-backend') args.skipBackend = true;
    else if (a === '--skip-frontend') args.skipFrontend = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/pre-push.mjs [--full] [--dry-run] [--base <ref>] [--files a,b,c] [--skip-backend] [--skip-frontend]');
      process.exit(0);
    } else throw new Error(`unknown argument: ${a} (see --help)`);
  }
  return args;
}

function git(args, { allowFail = false } = {}) {
  const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  if (res.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} failed: ${res.stderr.trim()}`);
  return res.status === 0 ? res.stdout : '';
}

function changedFiles(args) {
  if (args.files) return { files: args.files, baseNote: 'explicit --files list' };
  let base = args.base;
  if (!base) {
    for (const ref of ['origin/main', 'origin/HEAD', 'main']) {
      const mergeBase = git(['merge-base', 'HEAD', ref], { allowFail: true }).trim();
      if (mergeBase) {
        base = mergeBase;
        break;
      }
    }
  }
  if (!base) return { files: null, baseNote: 'no merge-base found (fail-closed: full plan)' };
  const diff = git(['diff', '--name-only', base]).split('\n').filter(Boolean);
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
  return {
    files: [...new Set([...diff, ...untracked])].sort(),
    baseNote: `diff vs merge-base ${base.slice(0, 12)} + untracked`,
  };
}

function loadSpecLists() {
  const critical = JSON.parse(fs.readFileSync(path.join(BACKEND, 'scripts', 'critical-specs.json'), 'utf8')).specs;
  const infra = JSON.parse(fs.readFileSync(path.join(BACKEND, 'scripts', 'infra-specs.json'), 'utf8')).specs;
  return { critical, infra, all: [...infra, ...critical] };
}

function tokensFor(file) {
  const parts = file.split('/');
  const tokens = new Set();
  for (const part of parts.slice(0, -1)) {
    for (const token of part.split(/[-_]/)) {
      if (token.length >= 4 && !GENERIC_TOKENS.has(token)) tokens.add(token);
    }
  }
  const stem = parts[parts.length - 1].replace(/\.(spec|test)?\.?[a-z]+$/, '');
  for (const token of stem.split(/[-_.]/)) {
    if (token.length >= 4 && !GENERIC_TOKENS.has(token)) tokens.add(token);
  }
  return tokens;
}

/** Select affected backend specs with a reason per spec. */
function selectBackendSpecs(files, lists) {
  const selected = new Map(); // spec -> reason
  const add = (spec, reason) => {
    if (lists.all.includes(spec) && !selected.has(spec)) selected.set(spec, reason);
  };
  for (const spec of ALWAYS_BACKEND_SPECS) add(spec, 'always (guard/boundary/architecture)');

  const fullTrigger = files.find(
    (f) => FULL_BACKEND_TRIGGERS.includes(f) || /^backend\/tsconfig.*\.json$/.test(f) || f === 'backend/nest-cli.json',
  );
  if (fullTrigger) {
    for (const spec of lists.all) add(spec, `fail-closed full (${fullTrigger} changed)`);
    return { selected, full: true };
  }

  let heuristicHits = 0;
  let srcChanged = false;
  for (const file of files) {
    if (file.startsWith('backend/test/') && file.endsWith('.spec.ts')) {
      const spec = file.slice('backend/'.length);
      if (lists.all.includes(spec)) add(spec, 'changed spec file');
      else if (fs.existsSync(path.join(ROOT, file))) selected.set(spec, 'changed spec file (not in lists)');
    } else if (file === 'backend/test/pins.ts' || file === 'ARCHITECTURE_INVARIANTS.md') {
      // Every wiring spec importing the pins re-asserts the guard tail.
      for (const spec of lists.all) {
        const specPath = path.join(BACKEND, spec);
        if (fs.existsSync(specPath) && fs.readFileSync(specPath, 'utf8').includes("from '../pins'")) {
          add(spec, `${file} changed (pins importer)`);
        }
      }
    } else if (file.startsWith('.github/workflows/') || file.startsWith('scripts/ci-') || file === 'scripts/pre-push.mjs') {
      for (const spec of WORKFLOW_SPECS) add(spec, `${file} changed (workflow guard)`);
    } else if (file.startsWith('backend/src/')) {
      srcChanged = true;
      const tokens = tokensFor(file.slice('backend/src/'.length));
      for (const spec of lists.all) {
        const base = path.basename(spec);
        for (const token of tokens) {
          if (base.includes(token)) {
            if (!selected.has(spec)) heuristicHits++;
            add(spec, `${file} ~ token "${token}"`);
            break;
          }
        }
      }
    }
  }
  if (srcChanged && heuristicHits === 0) {
    for (const spec of lists.critical) add(spec, 'fail-closed full critical (src change matched no spec name)');
    return { selected, full: true };
  }
  return { selected, full: false };
}

function pinsCheck() {
  const invariants = fs.readFileSync(path.join(ROOT, 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
  const ids = invariants.split('\n').filter((l) => l.startsWith('- INV-')).map((l) => l.split(' ')[1]);
  const pins = fs.readFileSync(path.join(BACKEND, 'test', 'pins.ts'), 'utf8');
  const match = pins.match(/GUARD_TAIL_INV = '([^']+)'/);
  const problems = [];
  if (!match) problems.push('backend/test/pins.ts has no GUARD_TAIL_INV literal');
  else if (ids[ids.length - 1] !== match[1]) problems.push(`guard tail ${match[1]} != last invariants entry ${ids[ids.length - 1]}`);
  if (new Set(ids).size !== ids.length) problems.push('duplicate invariant ids in ARCHITECTURE_INVARIANTS.md');
  return problems;
}

const results = [];
function runStep(label, cmd, cmdArgs, cwd, env = {}) {
  const started = Date.now();
  console.log(`\n=== ${label} ===\n$ ${cmd} ${cmdArgs.join(' ')}  (cwd ${path.relative(ROOT, cwd) || '.'})`);
  const res = spawnSync(cmd, cmdArgs, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=4096', ...env },
  });
  const seconds = (Date.now() - started) / 1000;
  const ok = res.status === 0;
  results.push({ label, ok, seconds });
  console.log(`--- ${label}: ${ok ? 'PASS' : `FAIL (exit ${res.status})`} in ${seconds.toFixed(1)}s`);
  return ok;
}

function runParallel(label, jobs) {
  // jobs: [{label, cmd, args, cwd}] — backend full shards.
  const started = Date.now();
  console.log(`\n=== ${label} (${jobs.length} parallel) ===`);
  return Promise.all(
    jobs.map(
      (job) =>
        new Promise((resolve) => {
          const child = spawn(job.cmd, job.args, {
            cwd: job.cwd,
            env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=4096' },
          });
          let out = '';
          child.stdout.on('data', (d) => { out += d; });
          child.stderr.on('data', (d) => { out += d; });
          child.on('close', (code) => resolve({ ...job, code, out }));
        }),
    ),
  ).then((done) => {
    let allOk = true;
    for (const job of done) {
      const ok = job.code === 0;
      if (!ok) {
        allOk = false;
        console.log(`\n--- ${job.label} output (tail) ---\n${job.out.split('\n').slice(-60).join('\n')}`);
      }
      console.log(`--- ${job.label}: ${ok ? 'PASS' : `FAIL (exit ${job.code})`}`);
    }
    results.push({ label, ok: allOk, seconds: (Date.now() - started) / 1000 });
    return allOk;
  });
}

async function main() {
  const started = Date.now();
  const args = parseArgs(process.argv.slice(2));
  const { files, baseNote } = changedFiles(args);
  const full = args.full || files === null;
  const sides = full ? { backend: true, frontend: true } : classify(files);
  if (args.skipBackend) sides.backend = false;
  if (args.skipFrontend) sides.frontend = false;

  console.log(`pre-push: ${baseNote}`);
  console.log(`pre-push: ${full ? 'FULL plan' : `${files.length} changed file(s)`}, backend=${sides.backend} frontend=${sides.frontend}${args.dryRun ? ' (dry-run)' : ''}`);
  if (!full && files.length > 0) {
    for (const file of files.slice(0, 40)) console.log(`  ${file}`);
    if (files.length > 40) console.log(`  …and ${files.length - 40} more`);
  }

  const pinsProblems = pinsCheck();
  console.log(`pre-push: pins check ${pinsProblems.length === 0 ? 'PASS' : `FAIL: ${pinsProblems.join('; ')}`}`);
  results.push({ label: 'pins consistency', ok: pinsProblems.length === 0, seconds: 0 });

  const lists = loadSpecLists();
  let backendSelection = null;
  if (sides.backend && !full) {
    backendSelection = selectBackendSpecs(files, lists);
    console.log(`pre-push: backend specs selected ${backendSelection.selected.size}/${lists.all.length}${backendSelection.full ? ' (fail-closed full)' : ''}`);
    const byReason = new Map();
    for (const [spec, reason] of backendSelection.selected) {
      if (!byReason.has(reason)) byReason.set(reason, []);
      byReason.get(reason).push(spec);
    }
    for (const [reason, specs] of [...byReason.entries()].slice(0, 25)) {
      console.log(`  [${reason}] ${specs.length} spec(s)${specs.length <= 6 ? `: ${specs.join(', ')}` : ''}`);
    }
    if (byReason.size > 25) console.log(`  …and ${byReason.size - 25} more reason groups`);
  }

  const frontendFiles = full ? [] : files.filter((f) => f.startsWith('frontend/'));
  // A shared/config/workflow change flips the frontend side on with
  // zero frontend files changed: fail-closed means the full suite,
  // not an empty `vitest related`.
  const frontendFull =
    full ||
    (sides.frontend && frontendFiles.length === 0) ||
    frontendFiles.some(
      (f) => f === 'frontend/package.json' || f === 'frontend/package-lock.json' || /^frontend\/(vite|vitest|tsconfig|eslint)/.test(f),
    );
  if (sides.frontend) {
    console.log(
      `pre-push: frontend ${frontendFull ? 'FULL sharded vitest (fail-closed/full)' : `vitest related on ${frontendFiles.length} changed file(s)`}`,
    );
  }

  if (args.dryRun) {
    console.log('\npre-push dry-run plan (nothing executed beyond pins check):');
    if (sides.backend || sides.frontend) console.log('  - maps:check');
    if (sides.backend) {
      console.log('  - backend typecheck (tsc --noEmit)');
      console.log('  - prettier --check on changed backend files');
      console.log(full
        ? '  - backend specs: 4 shards parallel (infra+critical, --workers 1 each)'
        : `  - backend specs: ${backendSelection.selected.size} via run-critical`);
    }
    if (sides.frontend) {
      console.log('  - frontend typecheck (tsc -b)');
      console.log(frontendFull ? '  - frontend lint (full)' : '  - eslint on changed frontend files (CI: full lint)');
      console.log('  - frontend qa guards (functional/api/contracts/routes/composition/architecture)');
      console.log(frontendFull ? '  - vitest --shard=1/4..4/4 sequential' : '  - vitest related --run');
    }
    console.log(`pre-push: dry-run done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    process.exitCode = pinsProblems.length === 0 ? 0 : 1;
    return;
  }

  if (sides.backend || sides.frontend) {
    runStep('maps:check', process.execPath, ['scripts/generate-project-maps.mjs', '--check'], ROOT);
  }

  if (sides.backend) {
    runStep('backend typecheck', process.execPath, [path.join(BACKEND, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'], BACKEND);
    const prettierFiles = (full ? [] : files.filter((f) => f.startsWith('backend/') && /\.(ts|mjs|cjs|js)$/.test(f)))
      .map((f) => f.slice('backend/'.length));
    if (prettierFiles.length > 0) {
      runStep('prettier --check (changed backend files)', path.join(BACKEND, 'node_modules', '.bin', 'prettier'), ['--check', ...prettierFiles], BACKEND);
    }
    if (full) {
      const jobs = [1, 2, 3, 4].map((shard) => ({
        label: `backend shard ${shard}/4`,
        cmd: 'sh',
        args: ['-c',
          `node scripts/run-critical.mjs --list scripts/infra-specs.json --workers 1 --shard ${shard}/4 --results test-runner-logs/pre-push-infra-shard-${shard}.json && ` +
          `node scripts/run-critical.mjs --workers 1 --shard ${shard}/4 --results test-runner-logs/pre-push-critical-shard-${shard}.json`],
        cwd: BACKEND,
      }));
      await runParallel('backend full specs (4 shards)', jobs);
    } else if (backendSelection.selected.size > 0) {
      const listPath = path.join(BACKEND, 'test-runner-logs', 'pre-push-specs.json');
      fs.mkdirSync(path.dirname(listPath), { recursive: true });
      fs.writeFileSync(listPath, `${JSON.stringify({ specs: [...backendSelection.selected.keys()] }, null, 2)}\n`);
      runStep(
        `backend affected specs (${backendSelection.selected.size})`,
        process.execPath,
        ['scripts/run-critical.mjs', '--list', 'test-runner-logs/pre-push-specs.json', '--workers', '4', '--results', 'test-runner-logs/pre-push-results.json'],
        BACKEND,
      );
    }
  }

  if (sides.frontend) {
    runStep('frontend typecheck', 'npm', ['run', 'typecheck'], FRONTEND);
    const lintFiles = frontendFiles
      .filter((f) => /\.(ts|tsx|js|cjs|mjs)$/.test(f))
      .map((f) => f.slice('frontend/'.length));
    if (lintFiles.length > 0 && !frontendFull) {
      runStep('eslint (changed frontend files)', process.execPath, ['./node_modules/eslint/bin/eslint.js', ...lintFiles], FRONTEND);
    } else if (frontendFull) {
      runStep('frontend lint (full)', 'npm', ['run', 'lint'], FRONTEND);
    }
    runStep('frontend qa guards', 'sh', ['-c',
      'rc=0; for cmd in qa:functional qa:api qa:contracts qa:routes qa:composition qa:architecture; do echo "=== $cmd ==="; npm run "$cmd" || rc=1; done; exit $rc'],
      FRONTEND);
    if (frontendFull) {
      for (const shard of [1, 2, 3, 4]) {
        runStep(`vitest shard ${shard}/4`, process.execPath,
          ['./node_modules/vitest/vitest.mjs', 'run', `--shard=${shard}/4`], FRONTEND);
      }
    } else if (frontendFiles.length > 0) {
      const related = frontendFiles.map((f) => f.slice('frontend/'.length));
      runStep('vitest related', process.execPath,
        ['./node_modules/vitest/vitest.mjs', 'related', ...related, '--run'], FRONTEND);
    }
  }

  const wall = (Date.now() - started) / 1000;
  console.log('\n=== pre-push summary ===');
  for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${r.seconds.toFixed(1)}s ${r.label}`);
  const failed = results.filter((r) => !r.ok);
  console.log(`pre-push: ${results.length - failed.length}/${results.length} checks passed, wall ${wall.toFixed(1)}s`);
  process.exitCode = failed.length > 0 ? 1 : 0;
}

main().catch((err) => {
  console.error(`pre-push: fatal: ${err.stack ?? err.message}`);
  process.exitCode = 2;
});

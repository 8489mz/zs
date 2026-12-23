#!/usr/bin/env node
/**
 * run-critical.mjs — parallel process-per-spec ts-node harness.
 *
 * Why a harness instead of Vitest / node --test:
 * - The suite is 123 plain assertion scripts (top-level asserts, async
 *   main()), not a test-framework suite. Vitest would report "no tests
 *   found" for them and an async main() kicked off with `void main()`
 *   races the runner — a silent-pass class this repo forbids.
 * - Per-process isolation is load-bearing: specs import the same service
 *   modules and several read/write module-level caches. One process per
 *   spec preserves exactly the isolation the `&&` chain had; loading
 *   many specs into one process (Vitest isolate:false, a single
 *   node --test process) would break it.
 * - `node --test`'s default concurrency is unbounded by memory; the
 *   explicit worker cap is the point of this file.
 *
 * What it does:
 * - Reads the spec list from ONE source of truth
 *   (backend/scripts/critical-specs.json by default, or --list <json>).
 *   For the critical list it also verifies the list against the
 *   `test:critical:serial` chain in backend/package.json and refuses to
 *   run on drift, so the two copies can never silently diverge.
 * - Spawns up to N worker processes, each running ONE spec via
 *   `ts-node --transpile-only`. Type-checking is skipped here on purpose:
 *   it already runs as a separate CI step (`tsc --noEmit` before the
 *   tests in both workflows), and measured 3-5x of spec time is the
 *   redundant per-process type-check.
 * - Streams each worker's output to a per-spec log file
 *   (backend/test-runner-logs/, *.log is gitignored) and prints one
 *   progress line per spec, a final table, and the tails of failures.
 * - Writes a machine-readable results.json (per-spec pass/fail, duration,
 *   exit, reason, and the failure tail for non-passing specs) so CI can
 *   render failing names + reasons into $GITHUB_STEP_SUMMARY via
 *   scripts/ci-summary.mjs. Default path: <log-dir>/results.json;
 *   override with --results <path> (CI passes one path per list so the
 *   infra and critical runs do not overwrite each other).
 * - Runs ALL specs even after failures (strictly more signal than the
 *   old `&&` chain, which aborted at the first failure) and exits
 *   non-zero iff any spec failed.
 *
 * Worker sizing: peak single-spec RSS measured 3.46 GB on 2026-12-05
 * (import-form4-clearance-gate.spec.ts; returns-payout-truth.spec.ts
 * 3.32 GB, van-field-return-cogs-residual-mirror.spec.ts ~2.8 GB and
 * still growing — all create one fresh PGlite per case). The budget
 * below deliberately reserves 4.5 GB per worker: three workers still
 * failed ci-full run 465 at the masked backend summary gate, so the
 * extra headroom covers runner/PostgreSQL overhead and parallel
 * contention instead of budgeting only the isolated spec peak.
 * Requested workers are clamped so workers * 4.5 GB stays under 80%
 * of RAM; CI runs with --workers 4 but clamps to 2 (16 GB runner),
 * this VM clamps to 1.
 * Per-spec watchdog: 10 min, then kill + report as a timeout failure.
 *
 * Usage:
 *   node scripts/run-critical.mjs [--list scripts/infra-specs.json]
 *                                  [--workers N] [--log-dir <dir>]
 *                                  [--results <path>] [--shard i/n]
 *
 * --shard i/n (CI matrix sharding): run only shard i's slice of the
 * list, partitioned by measured spec duration (weighted greedy LPT
 * over scripts/spec-timings.json: specs sorted by weight descending,
 * tie-break by original list index, each assigned to the currently
 * lightest shard; a spec missing from the timings file gets the
 * median known weight). Round-robin by list order left the slowest
 * of 4 shards at 11:55 against 7:11 for the fastest (ci-full run 761,
 * 2026-12-23) because spec durations span 0.1s to ~114s; weighting by
 * measured time is what balances the shards. If the timings file is
 * missing or unparseable the partition falls back to deterministic
 * round-robin by list order (index % n == i-1) and logs the fallback.
 * Either way the n shards partition the list exactly (no spec in two
 * shards, none dropped) as long as every shard reads the same list
 * and timings file. The serial-chain drift check still runs against
 * the FULL list before sharding. The summary job re-asserts the
 * partition by summing every shard's results.json against the list
 * length.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS_DIR = path.join(BACKEND_ROOT, 'scripts');
const DEFAULT_LIST = path.join(SCRIPTS_DIR, 'critical-specs.json');
const TIMINGS_FILE = path.join(SCRIPTS_DIR, 'spec-timings.json');
const DEFAULT_LOG_DIR = path.join(BACKEND_ROOT, 'test-runner-logs');
const PER_SPEC_PEAK_GB = 4.5; // conservative worker budget 2026-12-05: measured worst isolated RSS 3.46 GB, but 3 workers still failed ci-full run 465; reserve headroom for runner/PostgreSQL overhead and contention (design §1.2; re-measure whenever a heavy spec is added)
const MEMORY_BUDGET_FRACTION = 0.8;
const SPEC_TIMEOUT_MS = 10 * 60 * 1000; // watchdog per spec (design §7.2)
const TAIL_LINES = 40;
const TS_NODE_BIN = path.join(BACKEND_ROOT, 'node_modules', 'ts-node', 'dist', 'bin.js');

function usage() {
  console.log(
    'Usage: node scripts/run-critical.mjs [--list <specs.json>] [--workers N] [--log-dir <dir>] [--results <path>] [--shard i/n]\n' +
      '  --list    spec list JSON ({ "specs": ["test/critical/....spec.ts", ...] }), default scripts/critical-specs.json\n' +
      '  --workers worker cap; default min(4, cpus), clamped by memory (workers * 4.5 GB < 80% of RAM)\n' +
      '  --log-dir per-spec log directory, default backend/test-runner-logs\n' +
      '  --results results.json path, default <log-dir>/results.json\n' +
      '  --shard   i/n: run only shard i of n (weighted partition by scripts/spec-timings.json; round-robin fallback)',
  );
}

function parseArgs(argv) {
  const args = {
    list: DEFAULT_LIST,
    workers: undefined,
    logDir: DEFAULT_LOG_DIR,
    results: undefined,
    shard: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      usage();
      process.exit(0);
    } else if (a === '--list') {
      args.list = path.resolve(BACKEND_ROOT, argv[++i] ?? '');
    } else if (a === '--workers') {
      args.workers = Number(argv[++i]);
      if (!Number.isInteger(args.workers) || args.workers < 1) {
        throw new Error(`--workers must be a positive integer (got ${argv[i]})`);
      }
    } else if (a === '--log-dir') {
      args.logDir = path.resolve(BACKEND_ROOT, argv[++i] ?? '');
    } else if (a === '--results') {
      args.results = path.resolve(BACKEND_ROOT, argv[++i] ?? '');
    } else if (a === '--shard' || a.startsWith('--shard=')) {
      const value = a === '--shard' ? argv[++i] : a.slice('--shard='.length);
      const match = /^(\d+)\/(\d+)$/.exec(value ?? '');
      if (!match) throw new Error(`--shard must be i/n (got ${value})`);
      const index = Number(match[1]);
      const count = Number(match[2]);
      if (count < 1 || index < 1 || index > count) {
        throw new Error(`--shard must satisfy 1 <= i <= n (got ${value})`);
      }
      args.shard = { index, count };
    } else {
      throw new Error(`unknown argument: ${a} (see --help)`);
    }
  }
  return args;
}

function resolveWorkers(requested) {
  const cpus = os.cpus().length;
  const totalGb = os.totalmem() / 2 ** 30;
  const cap = Math.floor((totalGb * MEMORY_BUDGET_FRACTION) / PER_SPEC_PEAK_GB);
  if (cap < 1) {
    throw new Error(
      `refusing to start: ${totalGb.toFixed(1)} GB RAM cannot host even one ${PER_SPEC_PEAK_GB} GB spec worker`,
    );
  }
  const want = requested ?? Math.min(4, cpus);
  const workers = Math.min(want, cap);
  return { workers, want, cap, cpus, totalGb };
}

function loadList(listPath) {
  const raw = JSON.parse(fs.readFileSync(listPath, 'utf8'));
  if (!raw || !Array.isArray(raw.specs) || raw.specs.length === 0) {
    throw new Error(`${listPath}: expected { "specs": ["test/.../*.spec.ts", ...] } with at least one entry`);
  }
  const seen = new Set();
  for (const spec of raw.specs) {
    if (typeof spec !== 'string' || !spec.endsWith('.spec.ts')) {
      throw new Error(`${listPath}: bad entry (must be a .spec.ts path): ${JSON.stringify(spec)}`);
    }
    if (seen.has(spec)) throw new Error(`${listPath}: duplicate entry: ${spec}`);
    seen.add(spec);
  }
  return raw.specs;
}

/** The critical list has a second copy: the test:critical:serial chain in
 *  package.json. Refuse to run on drift so the two can never diverge. */
function verifyAgainstSerialChain(specs, listPath) {
  if (path.resolve(listPath) !== path.resolve(DEFAULT_LIST)) return;
  const pkg = JSON.parse(fs.readFileSync(path.join(BACKEND_ROOT, 'package.json'), 'utf8'));
  const serial = pkg?.scripts?.['test:critical:serial'];
  if (typeof serial !== 'string' || serial.length === 0) {
    throw new Error('package.json has no test:critical:serial chain to verify the spec list against');
  }
  const chainSpecs = [...serial.matchAll(/ts-node\s+(\S+\.spec\.ts)/g)].map((m) => m[1]);
  const mismatch = chainSpecs.length !== specs.length || chainSpecs.some((s, i) => s !== specs[i]);
  if (mismatch) {
    const onlyList = specs.filter((s) => !chainSpecs.includes(s));
    const onlyChain = chainSpecs.filter((s) => !specs.includes(s));
    throw new Error(
      `spec list drift: ${listPath} (${specs.length} specs) != test:critical:serial (${chainSpecs.length} specs). ` +
        `Only in list: ${onlyList.join(', ') || 'none'}. Only in chain: ${onlyChain.join(', ') || 'none'}. ` +
        'Regenerate one from the other; never hand-edit either.',
    );
  }
}

/** Measured per-spec durations (seconds) for weighted shard
 *  partitioning. Returns null when the file is missing/unparseable or
 *  carries no usable weight, so the caller falls back to round-robin —
 *  a stale or absent timings file may cost balance, never coverage. */
function loadTimings() {
  try {
    const raw = JSON.parse(fs.readFileSync(TIMINGS_FILE, 'utf8'));
    const timings = raw?.timings;
    if (!timings || typeof timings !== 'object' || Array.isArray(timings)) {
      throw new Error('expected { "timings": { "<spec>": <seconds>, ... } }');
    }
    const weights = Object.values(timings)
      .filter((w) => typeof w === 'number' && Number.isFinite(w) && w > 0)
      .sort((a, b) => a - b);
    if (weights.length === 0) throw new Error('no usable timing weights');
    const mid = Math.floor(weights.length / 2);
    const median = weights.length % 2 === 1 ? weights[mid] : (weights[mid - 1] + weights[mid]) / 2;
    return { timings, median };
  } catch (err) {
    console.log(
      `run-critical: WARNING spec timings unavailable (${err.message}); ` +
        'falling back to round-robin shard partition by list order',
    );
    return null;
  }
}

/** Shard i's slice of the full list. Weighted greedy LPT: specs sorted
 *  by measured weight descending (tie-break: original list index, so
 *  every shard computes the identical assignment from the same files),
 *  each assigned to the currently lightest shard (lowest index on a
 *  tie). Unknown specs weigh the median known duration. The returned
 *  slice runs heaviest-first (the assignment order above), so the
 *  long specs start immediately instead of tailing the shard — list
 *  order simulated up to ~35s slower on the worst shard. Without
 *  usable timings this is the old deterministic round-robin in list
 *  order. Either way the n slices are an exact partition of the
 *  list. */
function shardSlice(fullList, shard) {
  const loaded = loadTimings();
  if (!loaded) return fullList.filter((_, i) => i % shard.count === shard.index - 1);
  const weightOf = (spec) => {
    const w = loaded.timings[spec];
    return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : loaded.median;
  };
  const order = fullList.map((spec, i) => ({ spec, i, w: weightOf(spec) })).sort((a, b) => b.w - a.w || a.i - b.i);
  const loads = new Array(shard.count).fill(0);
  const mine = [];
  for (const entry of order) {
    let lightest = 0;
    for (let s = 1; s < shard.count; s++) {
      if (loads[s] < loads[lightest]) lightest = s;
    }
    loads[lightest] += entry.w;
    if (lightest === shard.index - 1) mine.push(entry);
  }
  console.log(
    `run-critical: weighted shard partition by spec-timings.json ` +
      `(shard ${shard.index}/${shard.count} estimated ${loads[shard.index - 1].toFixed(0)}s of spec time, ` +
      `unknown specs weigh the ${loaded.median.toFixed(1)}s median)`,
  );
  return mine.map((entry) => entry.spec); // heaviest-first, see above
}

function logFileName(spec) {
  return spec.replace(/\//g, '__').replace(/\.ts$/, '.log');
}

function tailLines(text, n) {
  const lines = text.split('\n');
  return lines.slice(Math.max(0, lines.length - n)).join('\n');
}

const RESULTS_TAIL_LINES = 30;
const RESULTS_TAIL_CHARS = 4000;

/** Machine-readable per-spec results for scripts/ci-summary.mjs (CI step
 *  summary: failing names + reasons). Failure tails only for non-passing
 *  specs, ANSI-stripped and capped. A write failure warns but never changes
 *  the run's exit code — the specs' verdict stands on its own. */
function writeResults(resultsPath, listPath, ordered, wallSeconds, shard) {
  const payload = {
    kind: 'run-critical',
    list: path.relative(BACKEND_ROOT, listPath),
    shard: shard ? `${shard.index}/${shard.count}` : null,
    generatedAt: new Date().toISOString(),
    total: ordered.length,
    passed: ordered.filter((r) => r.status === 'pass').length,
    failed: ordered.filter((r) => r.status !== 'pass').length,
    wallSeconds: Number(wallSeconds.toFixed(2)),
    specs: ordered.map((r) => {
      const entry = {
        spec: r.spec,
        status: r.status,
        exit: r.exit,
        durationSeconds: Number(r.seconds.toFixed(2)),
        reason: r.reason || '',
      };
      if (r.status !== 'pass') {
        let tail = '';
        try {
          // eslint-disable-next-line no-control-regex
          tail = tailLines(fs.readFileSync(r.logFile, 'utf8').replace(/\u001b\[[0-9;]*m/g, ''), RESULTS_TAIL_LINES);
        } catch {
          tail = '(log file unreadable)';
        }
        entry.failureTail =
          tail.length > RESULTS_TAIL_CHARS ? `…${tail.slice(tail.length - RESULTS_TAIL_CHARS)}` : tail;
      }
      return entry;
    }),
  };
  try {
    fs.mkdirSync(path.dirname(resultsPath), { recursive: true });
    const tmp = `${resultsPath}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`);
    fs.renameSync(tmp, resultsPath);
    console.log(`run-critical: results written to ${path.relative(BACKEND_ROOT, resultsPath)}`);
  } catch (err) {
    console.error(`run-critical: WARNING could not write results to ${resultsPath}: ${err.message}`);
  }
}

function runOne(spec, logDir) {
  const specAbs = path.join(BACKEND_ROOT, spec);
  const logFile = path.join(logDir, logFileName(spec));
  const started = Date.now();
  if (!fs.existsSync(specAbs)) {
    const seconds = (Date.now() - started) / 1000;
    fs.writeFileSync(logFile, `$ missing spec file: ${spec}\n`);
    return Promise.resolve({ spec, status: 'missing', exit: null, seconds, logFile, reason: 'file not found' });
  }
  const useBin = fs.existsSync(TS_NODE_BIN);
  const cmd = useBin ? process.execPath : 'npx';
  const cmdArgs = useBin ? [TS_NODE_BIN, '--transpile-only', specAbs] : ['ts-node', '--transpile-only', specAbs];
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: BACKEND_ROOT, env: process.env });
    let out = '';
    let timedOut = false;
    const watchdog = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, SPEC_TIMEOUT_MS);
    // If the timer is the only thing keeping the event loop alive, let the
    // process exit instead of waiting out the full 10 minutes.
    watchdog.unref();
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(watchdog);
      const seconds = (Date.now() - started) / 1000;
      fs.writeFileSync(logFile, `$ ${cmd} ${cmdArgs.join(' ')}\nspawn error: ${err.message}\n`);
      resolve({ spec, status: 'error', exit: null, seconds, logFile, reason: `spawn error: ${err.message}` });
    });
    child.on('close', (code, signal) => {
      clearTimeout(watchdog);
      const seconds = (Date.now() - started) / 1000;
      const header = `$ ${cmd} ${cmdArgs.join(' ')}\nexit: ${code ?? signal} (${seconds.toFixed(2)}s)\n---\n`;
      fs.writeFileSync(logFile, header + out);
      if (timedOut) {
        resolve({
          spec,
          status: 'timeout',
          exit: null,
          seconds,
          logFile,
          reason: `killed after ${SPEC_TIMEOUT_MS / 60000} min watchdog`,
        });
      } else if (code === 0) {
        resolve({ spec, status: 'pass', exit: 0, seconds, logFile, reason: '' });
      } else {
        resolve({ spec, status: 'fail', exit: code, seconds, logFile, reason: `exit ${code ?? signal}` });
      }
    });
  });
}

async function main() {
  const started = Date.now();
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`run-critical: ${err.message}`);
    usage();
    process.exitCode = 2;
    return;
  }
  let specs;
  let sizing;
  try {
    const fullList = loadList(args.list);
    // Drift check against the FULL list first: a shard must never hide
    // a list/chain divergence by simply not containing the drifted spec.
    verifyAgainstSerialChain(fullList, args.list);
    specs = args.shard ? shardSlice(fullList, args.shard) : fullList;
    if (specs.length === 0) {
      throw new Error(`--shard ${args.shard.index}/${args.shard.count} selects no specs from ${fullList.length}`);
    }
    sizing = resolveWorkers(args.workers);
  } catch (err) {
    console.error(`run-critical: ${err.message}`);
    process.exitCode = 2;
    return;
  }
  fs.mkdirSync(args.logDir, { recursive: true });
  const { workers, want, cap, cpus, totalGb } = sizing;
  const clampNote =
    workers < want
      ? ` (requested ${want}, clamped to ${workers} by memory: ${cap} max on ${totalGb.toFixed(1)} GB RAM)`
      : '';
  console.log(
    `run-critical: ${specs.length} specs${args.shard ? ` (shard ${args.shard.index}/${args.shard.count})` : ''}, ${workers} workers${clampNote} [cpus ${cpus}, RAM ${totalGb.toFixed(1)} GB], ` +
      `list ${path.relative(BACKEND_ROOT, args.list)}, logs ${path.relative(BACKEND_ROOT, args.logDir)}`,
  );

  const results = new Map();
  let next = 0;
  let running = 0;
  let done = 0;
  await new Promise((resolve) => {
    const launch = () => {
      while (running < workers && next < specs.length) {
        const spec = specs[next++];
        running++;
        runOne(spec, args.logDir).then((r) => {
          results.set(spec, r);
          running--;
          done++;
          const mark = r.status === 'pass' ? 'PASS' : r.status.toUpperCase();
          console.log(
            `[${String(done).padStart(3)}/${specs.length}] ${mark} ${r.seconds.toFixed(2)}s ${spec}${r.reason ? ` (${r.reason})` : ''}`,
          );
          if (next < specs.length) launch();
          else if (running === 0) resolve();
        });
      }
    };
    launch();
  });

  const ordered = specs.map((s) => results.get(s));
  const passed = ordered.filter((r) => r.status === 'pass').length;
  const failed = ordered.filter((r) => r.status !== 'pass');
  const wall = (Date.now() - started) / 1000;

  console.log('\n--- per-spec ---');
  for (const r of ordered) {
    console.log(
      `${r.status === 'pass' ? 'PASS' : r.status.toUpperCase().padEnd(7)} ${r.seconds.toFixed(2).padStart(7)}s ${r.exit === null ? '  -' : String(r.exit).padStart(3)}  ${r.spec}`,
    );
  }
  if (failed.length > 0) {
    console.log('\n--- failures (tail of each log) ---');
    for (const r of failed) {
      const text = fs.readFileSync(r.logFile, 'utf8');
      console.log(
        `\n## ${r.spec} [${r.status}${r.reason ? `: ${r.reason}` : ''}] log: ${path.relative(BACKEND_ROOT, r.logFile)}`,
      );
      console.log(tailLines(text, TAIL_LINES));
    }
  }
  console.log(
    `\nrun-critical: ${passed}/${specs.length} passed, ${failed.length} failed, wall ${wall.toFixed(1)}s, ` +
      `${workers} workers, logs in ${path.relative(BACKEND_ROOT, args.logDir)}`,
  );
  writeResults(args.results ?? path.join(args.logDir, 'results.json'), args.list, ordered, wall, args.shard);
  process.exitCode = failed.length > 0 ? 1 : 0;
}

main().catch((err) => {
  console.error(`run-critical: fatal: ${err.stack ?? err.message}`);
  process.exitCode = 2;
});

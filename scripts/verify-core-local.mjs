#!/usr/bin/env node
/*
 * verify:core-local (CORE-LOCAL rule, 2026-12-19)
 *
 * Horizontal core change (core/, common/, database/, migrations/, shared
 * guard/middleware/financial gate) => GitHub CI is never a discovery tool.
 * This runs the FULL critical matrix locally before any push, reusing CI's
 * exact 4-shard split (run-critical --shard i/4, list index % 4 == i-1)
 * for both the critical and infra lists, plus the full frontend vitest
 * suite in CI's 4 vitest shards. No bail: every shard runs even when a
 * sibling fails, and all failures are summarized in one pass at the end.
 *
 * Usage: npm run verify:core-local [-- --shards 4] [-- --workers 1]
 *        [-- --skip-frontend] [-- --skip-backend]
 * Exit code is non-zero iff any shard failed.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const SHARDS = Math.max(1, Number(opt("--shards", "4")) || 4);
const WORKERS = opt("--workers", "1");
const CONCURRENCY = Math.max(1, Number(opt("--concurrency", "2")) || 2);
const SKIP_FRONTEND = argv.includes("--skip-frontend");
const SKIP_BACKEND = argv.includes("--skip-backend");
const LOG_DIR = path.join(ROOT, "backend", "test-runner-logs", "core-local");
fs.mkdirSync(LOG_DIR, { recursive: true });

const jobs = [];
if (!SKIP_BACKEND) {
  for (let i = 1; i <= SHARDS; i++) {
    jobs.push({
      name: `critical shard ${i}/${SHARDS}`,
      cwd: path.join(ROOT, "backend"),
      cmd: process.execPath,
      args: [
        "scripts/run-critical.mjs",
        "--workers",
        WORKERS,
        "--shard",
        `${i}/${SHARDS}`,
        "--log-dir",
        path.join(LOG_DIR, `critical-${i}`),
        "--results",
        path.join(LOG_DIR, `results-critical-shard-${i}.json`),
      ],
    });
  }
  for (let i = 1; i <= SHARDS; i++) {
    jobs.push({
      name: `infra shard ${i}/${SHARDS}`,
      cwd: path.join(ROOT, "backend"),
      cmd: process.execPath,
      args: [
        "scripts/run-critical.mjs",
        "--list",
        "scripts/infra-specs.json",
        "--workers",
        WORKERS,
        "--shard",
        `${i}/${SHARDS}`,
        "--log-dir",
        path.join(LOG_DIR, `infra-${i}`),
        "--results",
        path.join(LOG_DIR, `results-infra-shard-${i}.json`),
      ],
    });
  }
}
if (!SKIP_FRONTEND) {
  for (let i = 1; i <= SHARDS; i++) {
    jobs.push({
      name: `vitest shard ${i}/${SHARDS}`,
      cwd: path.join(ROOT, "frontend"),
      cmd: process.execPath,
      args: [
        "./node_modules/vitest/vitest.mjs",
        "run",
        `--shard=${i}/${SHARDS}`,
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${path.join(LOG_DIR, `vitest-results-shard-${i}.json`)}`,
      ],
    });
  }
}

function run(job) {
  return new Promise((resolve) => {
    const started = Date.now();
    const logPath = path.join(
      LOG_DIR,
      `${job.name.replace(/[^a-z0-9]+/gi, "-")}.log`,
    );
    const log = fs.createWriteStream(logPath);
    const child = spawn(job.cmd, job.args, { cwd: job.cwd, env: process.env });
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    child.on("error", (err) =>
      resolve({ ...job, code: -1, err: String(err), logPath, secs: 0 }),
    );
    child.on("close", (code) =>
      resolve({
        ...job,
        code,
        logPath,
        secs: Math.round((Date.now() - started) / 1000),
      }),
    );
  });
}

console.log(
  `verify:core-local: ${jobs.length} shards, concurrency ${CONCURRENCY}, no bail (logs in ${LOG_DIR})`,
);
// Bounded concurrency: CI shards run on separate 16GB runners; locally a
// single spec can peak >3GB RSS, so unbounded parallel shards OOM the VM
// and manufacture false failures. Every shard still runs (no bail) and all
// failures surface in this one pass.
const results = [];
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      results.push(await run(job));
    }
  }),
);
results.sort((a, b) => a.name.localeCompare(b.name));

let failed = 0;
for (const r of results) {
  const ok = r.code === 0;
  if (!ok) failed++;
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${r.name}  (${r.secs}s)  log: ${r.logPath}`,
  );
  if (!ok) {
    // Surface failing spec/test names from the shard results json when present.
    const resultsArg = r.args.find(
      (a) => a.endsWith(".json") && a.includes("results"),
    );
    const vitestArg = r.args.find((a) => a.startsWith("--outputFile.json="));
    const jsonPath = resultsArg || (vitestArg ? vitestArg.split("=")[1] : null);
    try {
      const data = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
      const names = [];
      for (const s of data.specs || data.results || []) {
        if (
          s &&
          (s.ok === false || s.status === "failed" || s.passed === false)
        ) {
          names.push(
            s.spec || s.name || s.file || JSON.stringify(s).slice(0, 120),
          );
        }
      }
      for (const t of data.testResults || []) {
        if (t.status === "failed") names.push(t.name);
      }
      for (const n of names.slice(0, 60)) console.log(`       failed: ${n}`);
      if (names.length > 60)
        console.log(`       ... and ${names.length - 60} more`);
    } catch {
      console.log("       (no parseable results json; see log tail)");
      try {
        const tail = fs
          .readFileSync(r.logPath, "utf8")
          .trim()
          .split("\n")
          .slice(-25);
        for (const line of tail) console.log(`       ${line}`);
      } catch {}
    }
  }
}
console.log(
  failed === 0
    ? "VERIFY CORE-LOCAL GREEN - push allowed"
    : `VERIFY CORE-LOCAL RED - ${failed}/${results.length} shards failed, do not push`,
);
process.exit(failed === 0 ? 0 : 1);

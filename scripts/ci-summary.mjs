#!/usr/bin/env node
/**
 * ci-summary.mjs — render failing test names + reasons as Markdown for
 * $GITHUB_STEP_SUMMARY, so a red run names its failures on the run page
 * instead of forcing a log dive.
 *
 * Inputs (auto-detected per file):
 *   - run-critical results.json (backend/scripts/run-critical.mjs):
 *       { kind: "run-critical", list, specs: [{ spec, status, exit,
 *         durationSeconds, reason, failureTail }] }
 *   - Vitest JSON reporter output (--reporter=json --outputFile.json=...):
 *       { numTotalTests, numPassedTests, numFailedTests,
 *         testResults: [{ name, status, startTime, endTime, message,
 *           assertionResults: [{ fullName, status, duration,
 *             failureMessages }] }] }
 *
 * Fail-soft by design: a missing/unparseable results file renders a visible
 * warning line and the script still exits 0 — the summary must never mask
 * or replace the real gate verdict of the job that produced the results.
 * Output is capped (failed entries, tail lines/chars) well under the
 * 1 MB step-summary limit.
 *
 * Usage: node scripts/ci-summary.mjs --title "Backend specs" a.json [b.json...]
 *        (append stdout to $GITHUB_STEP_SUMMARY in the workflow)
 *
 * Verify mode (the ci-full summary jobs, which are the last-green
 * proof for their side): --verify turns this from fail-soft rendering
 * into the gate itself. It exits 1 when any results file is missing
 * or unparseable, when any spec/test failed, or when the shard
 * partition does not add up:
 *   --expect-list <specs.json> (repeatable): the union of the
 *     run-critical results for that list must equal the list exactly
 *     — same count, no missing spec, no duplicate across shards, no
 *     extra spec. This is what proves every matrix shard ran its slice
 *     of critical-specs.json, not all-but-one shard and a silent skip.
 *   --min-vitest-suites N --min-vitest-tests N: the summed vitest
 *     numTotalTestSuites / numTotalTests across shards must reach
 *     the floors, and no test file may appear in two shards.
 * Rendering still happens in verify mode (failures named in the step
 * summary); only the exit code changes.
 */
import * as fs from 'node:fs';

const MAX_FAILED_RENDERED = 50;
const MAX_TAIL_LINES = 25;
const MAX_TAIL_CHARS = 3000;
const SLOWEST_RENDERED = 5;

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text ?? '').replace(/\u001b\[[0-9;]*m/g, '');
}

function tail(text, maxLines = MAX_TAIL_LINES, maxChars = MAX_TAIL_CHARS) {
  const lines = stripAnsi(text).trimEnd().split('\n');
  let out = lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
  if (out.length > maxChars) out = `…${out.slice(out.length - maxChars)}`;
  return out;
}

function fence(text) {
  // Neutralise backtick runs so a failure tail cannot break out of the fence.
  return '```text\n' + text.replace(/`{3,}/g, "'''") + '\n```';
}

function fmtSeconds(s) {
  return typeof s === 'number' && Number.isFinite(s) ? `${s.toFixed(2)}s` : '—';
}

/** Normalise one results file to { label, total, passed, failed: [{name,
 *  durationSeconds, reason, tail}], slowest: [{name, durationSeconds}] }. */
function normalise(file, data) {
  if (data && data.kind === 'run-critical' && Array.isArray(data.specs)) {
    const failed = data.specs
      .filter((s) => s.status !== 'pass')
      .map((s) => ({
        name: s.spec,
        durationSeconds: s.durationSeconds,
        reason: `${s.status}${s.reason ? `: ${s.reason}` : ''}`,
        tail: s.failureTail || '',
      }));
    const slowest = [...data.specs]
      .sort((a, b) => (b.durationSeconds ?? 0) - (a.durationSeconds ?? 0))
      .slice(0, SLOWEST_RENDERED)
      .map((s) => ({ name: s.spec, durationSeconds: s.durationSeconds }));
    return {
      label: data.list ? `run-critical (${data.list})${data.shard ? ` shard ${data.shard}` : ''}` : 'run-critical',
      total: data.specs.length,
      passed: data.specs.length - failed.length,
      failed,
      slowest,
      unit: 'specs',
      kind: 'run-critical',
      list: data.list || '',
      specNames: data.specs.map((spec) => spec.spec),
    };
  }
  if (data && Array.isArray(data.testResults)) {
    const failed = [];
    const files = [];
    for (const fileResult of data.testResults) {
      const fileName = String(fileResult.name || '(unknown file)').replace(/^.*\/(frontend\/)/, '$1');
      const fileSeconds =
        typeof fileResult.startTime === 'number' && typeof fileResult.endTime === 'number'
          ? (fileResult.endTime - fileResult.startTime) / 1000
          : undefined;
      files.push({ name: fileName, durationSeconds: fileSeconds });
      const assertions = Array.isArray(fileResult.assertionResults) ? fileResult.assertionResults : [];
      let fileHasFailedAssertion = false;
      for (const a of assertions) {
        if (a.status === 'failed') {
          fileHasFailedAssertion = true;
          failed.push({
            name: `${fileName} › ${a.fullName || a.title || '(unnamed test)'}`,
            durationSeconds: typeof a.duration === 'number' ? a.duration / 1000 : undefined,
            reason: 'failed',
            tail: tail((a.failureMessages || []).join('\n')),
          });
        }
      }
      if (fileResult.status === 'failed' && !fileHasFailedAssertion) {
        // Suite-level failure (import/collection error): no assertion ran.
        failed.push({
          name: fileName,
          durationSeconds: fileSeconds,
          reason: 'suite failed',
          tail: tail(fileResult.message || ''),
        });
      }
    }
    const total = typeof data.numTotalTests === 'number' ? data.numTotalTests : files.length;
    const passed = typeof data.numPassedTests === 'number' ? data.numPassedTests : total - failed.length;
    return {
      label: 'vitest',
      total,
      passed,
      failed,
      slowest: files
        .sort((a, b) => (b.durationSeconds ?? 0) - (a.durationSeconds ?? 0))
        .slice(0, SLOWEST_RENDERED),
      unit: 'tests',
      kind: 'vitest',
      suites: typeof data.numTotalTestSuites === 'number' ? data.numTotalTestSuites : files.length,
      fileNames: files.map((f) => f.name),
      failedSuites: typeof data.numFailedTestSuites === 'number' ? data.numFailedTestSuites : 0,
      failedTests: typeof data.numFailedTests === 'number' ? data.numFailedTests : failed.length,
    };
  }
  throw new Error(`${file}: unrecognised results format (expected run-critical or vitest JSON)`);
}

function render(title, files) {
  const out = [`## ${title}`, ''];
  const results = [];
  const unreadable = [];
  for (const file of files) {
    let result;
    try {
      result = normalise(file, JSON.parse(fs.readFileSync(file, 'utf8')));
      result.file = file;
      results.push(result);
    } catch (err) {
      unreadable.push({ file, message: err.message });
      out.push(`> ⚠️ No readable results in \`${file}\` (${err.message}). The step outcome above is the verdict.`, '');
      continue;
    }
    const mark = result.failed.length > 0 ? '❌' : '✅';
    out.push(
      `### ${mark} ${result.label}: ${result.passed}/${result.total} ${result.unit} passed, ${result.failed.length} failed`,
      '',
    );
    if (result.failed.length > 0) {
      out.push('| Failed | Duration | Reason |', '| --- | --- | --- |');
      for (const f of result.failed.slice(0, MAX_FAILED_RENDERED)) {
        out.push(`| \`${f.name.replace(/\|/g, '\\|')}\` | ${fmtSeconds(f.durationSeconds)} | ${f.reason} |`);
      }
      if (result.failed.length > MAX_FAILED_RENDERED) {
        out.push('', `…and ${result.failed.length - MAX_FAILED_RENDERED} more failed (see job log / artifacts).`);
      }
      out.push('');
      for (const f of result.failed.slice(0, MAX_FAILED_RENDERED)) {
        if (!f.tail) continue;
        out.push(`<details><summary>Failure tail — <code>${f.name}</code></summary>`, '', fence(tail(f.tail)), '', '</details>', '');
      }
    } else if (result.slowest.length > 0) {
      out.push(`Slowest ${result.unit}:`, '');
      for (const s of result.slowest) out.push(`- ${fmtSeconds(s.durationSeconds)} \`${s.name}\``);
      out.push('');
    }
  }
  return { markdown: out.join('\n'), results, unreadable };
}

/** Strict partition/count assertions for the summary jobs. Returns a
 *  list of problem strings; empty means the shards add up exactly. */
function verify(results, unreadable, expectLists, minVitestSuites, minVitestTests) {
  const problems = [];
  for (const u of unreadable) problems.push(`unreadable results file ${u.file}: ${u.message}`);
  if (results.length === 0) problems.push('no readable results files at all');
  for (const result of results) {
    if (result.failed.length > 0) {
      problems.push(`${result.label} (${result.file}): ${result.failed.length} failed`);
    }
  }
  for (const expectList of expectLists) {
    let expected;
    try {
      expected = JSON.parse(fs.readFileSync(expectList, 'utf8')).specs;
      if (!Array.isArray(expected)) throw new Error('no specs array');
    } catch (err) {
      problems.push(`cannot read expected list ${expectList}: ${err.message}`);
      continue;
    }
    // Results carry the list path relative to backend/ (scripts/...);
    // the workflow passes the repo-relative path (backend/scripts/...).
    const matching = results.filter(
      (r) => r.kind === 'run-critical' && (expectList === r.list || expectList.endsWith(`/${r.list}`)),
    );
    if (matching.length === 0) {
      problems.push(`${expectList}: no shard results found for this list`);
      continue;
    }
    const seen = new Map();
    for (const result of matching) {
      for (const spec of result.specNames) seen.set(spec, (seen.get(spec) || 0) + 1);
    }
    const total = matching.reduce((sum, r) => sum + r.total, 0);
    const duplicates = [...seen.entries()].filter(([, n]) => n > 1).map(([spec]) => spec);
    const missing = expected.filter((spec) => !seen.has(spec));
    const extra = [...seen.keys()].filter((spec) => !expected.includes(spec));
    if (total !== expected.length) {
      problems.push(`${expectList}: shard results total ${total} specs, list has ${expected.length}`);
    }
    if (duplicates.length > 0) problems.push(`${expectList}: duplicated across shards: ${duplicates.join(', ')}`);
    if (missing.length > 0) problems.push(`${expectList}: missing from shard results: ${missing.join(', ')}`);
    if (extra.length > 0) problems.push(`${expectList}: not in list but ran: ${extra.join(', ')}`);
  }
  if (minVitestSuites > 0 || minVitestTests > 0) {
    const vitest = results.filter((r) => r.kind === 'vitest');
    if (vitest.length === 0) {
      problems.push('no vitest shard results found');
    } else {
      const suites = vitest.reduce((sum, r) => sum + r.suites, 0);
      const tests = vitest.reduce((sum, r) => sum + r.total, 0);
      if (suites < minVitestSuites) problems.push(`vitest suites ${suites} < floor ${minVitestSuites} (a shard is missing or files were dropped)`);
      if (tests < minVitestTests) problems.push(`vitest tests ${tests} < floor ${minVitestTests} (a shard is missing or tests were dropped)`);
      const seen = new Map();
      for (const result of vitest) {
        for (const name of result.fileNames) seen.set(name, (seen.get(name) || 0) + 1);
      }
      const duplicates = [...seen.entries()].filter(([, n]) => n > 1).map(([name]) => name);
      if (duplicates.length > 0) problems.push(`vitest files in more than one shard: ${duplicates.join(', ')}`);
    }
  }
  return problems;
}

function main() {
  const argv = process.argv.slice(2);
  let title = 'Test results';
  let strict = false;
  const expectLists = [];
  let minVitestSuites = 0;
  let minVitestTests = 0;
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--title') title = argv[++i] || title;
    else if (argv[i] === '--verify') strict = true;
    else if (argv[i] === '--expect-list') expectLists.push(argv[++i]);
    else if (argv[i] === '--min-vitest-suites') minVitestSuites = Number(argv[++i]) || 0;
    else if (argv[i] === '--min-vitest-tests') minVitestTests = Number(argv[++i]) || 0;
    else files.push(argv[i]);
  }
  if (files.length === 0) {
    console.log(`## ${title}\n\n> ⚠️ ci-summary called with no results files.\n`);
    if (strict) process.exitCode = 1;
    return;
  }
  const { markdown, results, unreadable } = render(title, files);
  console.log(markdown);
  if (strict) {
    const problems = verify(results, unreadable, expectLists, minVitestSuites, minVitestTests);
    if (problems.length > 0) {
      console.log('\n### ❌ Shard verification failed\n');
      for (const problem of problems) console.log(`- ${problem}`);
      process.exitCode = 1;
    } else {
      console.log('\n### ✅ Shard verification passed (counts add up, no missing/duplicate/failed)\n');
    }
  }
}

main();

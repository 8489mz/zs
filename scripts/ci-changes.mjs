#!/usr/bin/env node
/**
 * ci-changes.mjs — per-side "last green" change detection for ci.yml / ci-full.yml.
 *
 * Why not diff against github.event.before (the old plain-git filter)?
 * With cancel-in-progress on main, a superseded push is cancelled before it
 * proves anything. Diffing the next push against that cancelled commit would
 * silently drop the cancelled commit's changes from testing (they are in the
 * tree, but no job ever ran on them). Instead each side diffs against the
 * last commit where THAT SIDE'S JOB in THIS WORKFLOW actually succeeded —
 * a skipped job is not success, so a side that was path-skipped (or whose
 * run was cancelled/failed) keeps its older base and the next run that does
 * touch it re-tests everything since the last proof.
 *
 * How the last-green base is found (GitHub API, GITHUB_TOKEN, actions: read):
 *   1. GET /repos/{repo}/actions/workflows/{workflow}/runs
 *        ?branch={branch}&event=push&status=success&per_page=30
 *      (successful runs on this branch, newest first; the current run and
 *      any run newer than it are excluded).
 *   2. For each run, GET /repos/{repo}/actions/runs/{id}/jobs and look for
 *      the side's job name with conclusion == "success" (not "skipped").
 *      The first (newest) such run's head_sha is that side's base.
 *   3. The base must exist locally and be an ancestor of HEAD.
 *   4. backend  = classify(git diff --name-only <backendBase>..HEAD).backend
 *      frontend = classify(git diff --name-only <frontendBase>..HEAD).frontend
 *
 * FAIL-CLOSED: any API failure, missing token, unknown/non-ancestor base,
 * no last-green within the scanned runs, or a non-push event (PR/dispatch)
 * outputs backend=true AND frontend=true. A shared/config/workflow/root or
 * otherwise unclassified path also forces both sides. Docs-only paths
 * (docs/**, *.md except ARCHITECTURE_INVARIANTS.md) force neither side.
 * This script always exits 0: "both sides full" is the failure mode, never
 * a red changes job that skips everything downstream.
 *
 * Usage:
 *   node scripts/ci-changes.mjs --workflow ci-full.yml \
 *     --backend-job backend --frontend-job frontend
 * Env: GITHUB_EVENT_NAME, GITHUB_SHA, GITHUB_REF_NAME, GITHUB_REPOSITORY,
 *      GITHUB_TOKEN, GITHUB_RUN_ID, GITHUB_RUN_NUMBER, GITHUB_OUTPUT,
 *      GITHUB_STEP_SUMMARY, GITHUB_API_URL (optional).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const MAX_RUNS_SCANNED = 30;
const API_TIMEOUT_MS = 15_000;

/**
 * Classify changed paths into the sides that must run.
 * backend/** -> backend; frontend/** and releases/** -> frontend;
 * docs/** and *.md (except ARCHITECTURE_INVARIANTS.md) -> neither;
 * everything else (shared, config, workflow, root, unknown top-level)
 * -> BOTH (fail-closed).
 */
export function classify(files) {
  let backend = false;
  let frontend = false;
  for (const file of files) {
    if (!file) continue;
    if (file === 'ARCHITECTURE_INVARIANTS.md') {
      backend = true;
      frontend = true;
    } else if (file.startsWith('docs/') || file.endsWith('.md')) {
      // docs-only: neither code side
    } else if (file.startsWith('backend/')) {
      backend = true;
    } else if (file.startsWith('frontend/') || file.startsWith('releases/')) {
      frontend = true;
    } else {
      backend = true;
      frontend = true;
    }
  }
  return { backend, frontend };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--workflow') args.workflow = argv[++i];
    else if (a === '--backend-job') args.backendJob = argv[++i];
    else if (a === '--frontend-job') args.frontendJob = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!args.workflow || !args.backendJob || !args.frontendJob) {
    throw new Error('usage: ci-changes.mjs --workflow <file.yml> --backend-job <name> --frontend-job <name>');
  }
  return args;
}

function emit(backend, frontend, note, detail = '') {
  console.log(`ci-changes: backend=${backend} frontend=${frontend} — ${note}`);
  if (detail) console.log(detail);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `backend=${backend}\nfrontend=${frontend}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## Change detection (per-side last-green)\n\n` +
        `| Side | Runs? |\n| --- | --- |\n| backend | ${backend} |\n| frontend | ${frontend} |\n\n${note}\n${detail ? `\n${detail}\n` : ''}\n`,
    );
  }
}

function failClosed(reason) {
  console.log(`::warning::ci-changes fail-closed (both sides full): ${reason}`);
  emit(true, true, `fail-closed: ${reason}`);
}

async function api(pathname, token) {
  const base = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
  const res = await fetch(`${base}${pathname}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'zs-ci-changes',
    },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub API ${pathname} -> HTTP ${res.status}`);
  return res.json();
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' });
}

function isAncestor(base, head) {
  try {
    git(['cat-file', '-e', `${base}^{commit}`]);
    execFileSync('git', ['merge-base', '--is-ancestor', base, head], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    failClosed(err.message);
    return;
  }

  const event = process.env.GITHUB_EVENT_NAME || '';
  const head = process.env.GITHUB_SHA || '';
  const branch = process.env.GITHUB_REF_NAME || '';
  const repo = process.env.GITHUB_REPOSITORY || '';
  const token = process.env.GITHUB_TOKEN || '';
  const runId = Number(process.env.GITHUB_RUN_ID || 0);
  const runNumber = Number(process.env.GITHUB_RUN_NUMBER || 0);

  if (event !== 'push') {
    emit(true, true, `event "${event || 'unknown'}" is not a push — both sides full`);
    return;
  }
  if (!head || !branch || !repo || !token) {
    failClosed('missing GITHUB_SHA / GITHUB_REF_NAME / GITHUB_REPOSITORY / GITHUB_TOKEN');
    return;
  }

  let bases;
  try {
    const runsData = await api(
      `/repos/${repo}/actions/workflows/${encodeURIComponent(args.workflow)}/runs` +
        `?branch=${encodeURIComponent(branch)}&event=push&status=success&per_page=${MAX_RUNS_SCANNED}`,
      token,
    );
    const runs = (runsData.workflow_runs || []).filter(
      (r) =>
        r.head_branch === branch &&
        r.event === 'push' &&
        r.conclusion === 'success' &&
        r.id !== runId &&
        (!runNumber || !r.run_number || r.run_number < runNumber),
    );
    bases = { backend: null, frontend: null };
    for (const run of runs) {
      if (bases.backend && bases.frontend) break;
      const jobsData = await api(`/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`, token);
      const jobs = jobsData.jobs || [];
      for (const side of ['backend', 'frontend']) {
        if (bases[side]) continue;
        const jobName = side === 'backend' ? args.backendJob : args.frontendJob;
        const job = jobs.find((j) => j.name === jobName);
        // "skipped" (path-filtered) is NOT proof: only an actual success
        // advances that side's base.
        if (job && job.conclusion === 'success') bases[side] = run.head_sha;
      }
    }
  } catch (err) {
    failClosed(`last-green lookup failed: ${err.message}`);
    return;
  }

  if (!bases.backend || !bases.frontend) {
    failClosed(
      `no last-green ${!bases.backend ? args.backendJob : args.frontendJob} job ` +
        `within the last ${MAX_RUNS_SCANNED} successful ${args.workflow} runs on ${branch}`,
    );
    return;
  }
  for (const side of ['backend', 'frontend']) {
    if (!isAncestor(bases[side], head)) {
      failClosed(`${side} last-green base ${bases[side]} is not an ancestor of HEAD ${head} (force-push?)`);
      return;
    }
  }

  const decision = {};
  const detailLines = [];
  for (const side of ['backend', 'frontend']) {
    const files = git(['diff', '--name-only', bases[side], head]).split('\n').filter(Boolean);
    decision[side] = classify(files)[side];
    detailLines.push(
      `- ${side}: base \`${bases[side].slice(0, 12)}\` (last successful ${side === 'backend' ? args.backendJob : args.frontendJob} job), ` +
        `${files.length} changed file(s) since, runs=${decision[side]}`,
    );
  }
  emit(decision.backend, decision.frontend, `diffed per side against last-green on ${branch}`, detailLines.join('\n'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    // Last resort: never let change detection skip a side by crashing.
    try {
      failClosed(`unexpected error: ${err.message}`);
    } catch {
      console.log('backend=true\nfrontend=true');
    }
  });
}

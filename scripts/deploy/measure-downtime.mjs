#!/usr/bin/env node
/**
 * Deploy downtime measurement (DEPLOY-14). No dependencies.
 *
 * Every 500ms: GET /api/health/ready, GET /, and
 * POST /api/__zs_write_block_probe__ (a route that does not
 * exist and writes nothing; nginx answers 503 maintenance
 * while the write-block is on, the backend 404 when open).
 *
 * Rate budget: the API limit is 600 requests/min per IP.
 * This tool sends 2 API requests per 500ms = 240/min and
 * never more. WARNING: do not run it from a shop network
 * where a cashier shares the same public IP - the cashier
 * would share the rate-limit budget. Any 429 makes the
 * measurement inconclusive (429 is never counted as downtime).
 *
 * Before the run it collects asset URLs from index.html and
 * sw.js; after the run it re-requests them with a random
 * query (bypassing the Cloudflare cache) and counts 404s -
 * proof that previous-build assets still resolve.
 *
 * Output: JSON on stdout plus a human summary on stderr.
 * Longest continuous read/write downtime, p50/p95 latency
 * before/during/after (split at the first non-200 window).
 * Has a maximum duration and stops on its own.
 *
 * Usage: node measure-downtime.mjs --url https://app.example.com
 *        [--duration 300] [--interval-ms 500]
 */
'use strict';

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
if (args.includes('--help') || !argValue('--url')) {
  console.error(
    'Usage: node measure-downtime.mjs --url <base> [--duration <seconds, default 300>] [--interval-ms 500]\n' +
      'Sends at most 240 API requests/min (limit is 600/min per IP).\n' +
      'WARNING: never run from a shop network where a cashier shares the public IP.',
  );
  process.exit(args.includes('--help') ? 0 : 1);
}
const base = argValue('--url').replace(/\/$/, '');
const durationS = Math.min(Number(argValue('--duration', '300')) || 300, 3600);
const intervalMs = Math.max(Number(argValue('--interval-ms', '500')) || 500, 500);
if (intervalMs < 500) throw new Error('interval below 500ms would exceed the rate budget');

async function probe(method, path) {
  const started = Date.now();
  try {
    const res = await fetch(base + path, {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(4000),
      headers: { 'cache-control': 'no-cache' },
    });
    const body = await res.text().catch(() => '');
    return { status: res.status, ms: Date.now() - started, body };
  } catch (e) {
    return { status: 0, ms: Date.now() - started, body: '', error: String(e && e.name) };
  }
}

function classifyWrite(r) {
  if (r.status === 404) return 'open';
  if (r.status === 503 && /maintenance/i.test(r.body)) return 'maintenance';
  return 'error';
}

async function collectAssets() {
  const found = new Set();
  for (const path of ['/', '/sw.js']) {
    const r = await probe('GET', path);
    if (r.status !== 200) continue;
    for (const m of r.body.matchAll(/(?:src|href)=["']([^"']+)["']|["'](\/assets\/[^"']+)["']/g)) {
      const url = m[1] || m[2];
      if (url && url.includes('/assets/')) found.add(url.split('?')[0]);
    }
  }
  return [...found];
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function main() {
  const assetsBefore = await collectAssets();
  const samples = [];
  const counters = { s502: 0, s503maintenance: 0, s503other: 0, s504: 0, s429: 0, timeout: 0 };
  const deadline = Date.now() + durationS * 1000;
  while (Date.now() < deadline) {
    const tick = Date.now();
    const [ready, root, write] = await Promise.all([
      probe('GET', '/api/health/ready'),
      probe('GET', '/'),
      probe('POST', '/api/__zs_write_block_probe__'),
    ]);
    for (const r of [ready, root, write]) {
      if (r.status === 502) counters.s502 += 1;
      else if (r.status === 504) counters.s504 += 1;
      else if (r.status === 429) counters.s429 += 1;
      else if (r.status === 0) counters.timeout += 1;
      else if (r.status === 503) {
        if (/maintenance/i.test(r.body)) counters.s503maintenance += 1;
        else counters.s503other += 1;
      }
    }
    samples.push({
      t: tick,
      readOk: ready.status === 200 && root.status === 200,
      writeState: classifyWrite(write),
      readyMs: ready.ms,
      rootMs: root.ms,
      statuses: [ready.status, root.status, write.status],
    });
    const wait = intervalMs - (Date.now() - tick);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }

  // Longest continuous downtime windows (sample-granular).
  function longest(pred) {
    let best = 0;
    let runStart = null;
    for (const s of samples) {
      if (pred(s)) {
        if (runStart === null) runStart = s.t;
        best = Math.max(best, s.t - runStart + intervalMs);
      } else runStart = null;
    }
    return best / 1000;
  }
  const firstBad = samples.findIndex((s) => !s.readOk || s.writeState !== 'open');
  const lastBad = samples.length - 1 - [...samples].reverse().findIndex((s) => !s.readOk || s.writeState !== 'open');
  const phases = { before: [], during: [], after: [] };
  samples.forEach((s, i) => {
    const phase = firstBad < 0 ? 'before' : i < firstBad ? 'before' : i > lastBad ? 'after' : 'during';
    phases[phase].push(s.readyMs);
  });

  let asset404 = 0;
  for (const asset of assetsBefore) {
    const r = await probe('GET', `${asset}?zs-measure=${Math.random().toString(36).slice(2)}`);
    if (r.status === 404) asset404 += 1;
  }

  const result = {
    url: base,
    durationS,
    intervalMs,
    samples: samples.length,
    apiRequestsPerMinute: Math.round(2 * (60000 / intervalMs)),
    counters,
    inconclusive: counters.s429 > 0,
    longestReadDowntimeS: longest((s) => !s.readOk),
    longestWriteDowntimeS: longest((s) => s.writeState !== 'open'),
    latencyReadyMs: Object.fromEntries(
      Object.entries(phases).map(([k, v]) => [k, { p50: percentile(v, 50), p95: percentile(v, 95), n: v.length }]),
    ),
    assetsChecked: assetsBefore.length,
    assets404After: asset404,
  };
  console.log(JSON.stringify(result, null, 2));
  console.error(
    `read downtime max ${result.longestReadDowntimeS}s, write downtime max ${result.longestWriteDowntimeS}s, ` +
      `assets 404 after: ${asset404}/${assetsBefore.length}` +
      (result.inconclusive ? ', INCONCLUSIVE (429 seen)' : ''),
  );
}

main().catch((e) => {
  console.error('measure-downtime failed: ' + e.message);
  process.exit(1);
});

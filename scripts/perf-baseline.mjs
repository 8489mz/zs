#!/usr/bin/env node
/**
 * Performance baseline (2026-12-20 closure pack, item 11).
 *
 * Records response times for the 10 hottest endpoints plus the frontend
 * bundle budget check (qa:perf:dist, entry chunk <= 650KB — the ceiling
 * never rises) into a JSON report, so regressions are visible as a diff
 * between two baseline runs instead of a feeling.
 *
 * Usage:
 *   node scripts/perf-baseline.mjs [--base https://app.zsystemai.com]
 *                                  [--token <bearer>] [--out report.json]
 * Without --token only the public health endpoints are timed; authed
 * endpoints are reported as skipped, never faked.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const base = argValue('--base', process.env.ZS_PERF_BASE || 'https://app.zsystemai.com').replace(/\/$/, '');
const token = argValue('--token', process.env.ZS_PERF_TOKEN || '');
const out = argValue('--out', '');

const ENDPOINTS = [
  { name: 'health-ready', path: '/api/health/ready', auth: false },
  { name: 'health', path: '/api/health', auth: false },
  { name: 'pos-catalog', path: '/api/pos/catalog', auth: true },
  { name: 'sales-list', path: '/api/sales?page=1&limit=20', auth: true },
  { name: 'products-list', path: '/api/products?page=1&limit=20', auth: true },
  { name: 'customers-list', path: '/api/customers?page=1&limit=20', auth: true },
  { name: 'inventory-stock', path: '/api/inventory/stock?page=1&limit=20', auth: true },
  { name: 'dashboard-summary', path: '/api/dashboard/summary', auth: true },
  { name: 'van-active-trip', path: '/api/van-sales/trips/active', auth: true },
  { name: 'accounting-accounts', path: '/api/accounting/accounts', auth: true },
];

async function timeEndpoint(endpoint) {
  if (endpoint.auth && !token) return { ...endpoint, skipped: 'no token' };
  const started = performance.now();
  try {
    const res = await fetch(`${base}${endpoint.path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(15000),
    });
    await res.arrayBuffer();
    return { ...endpoint, status: res.status, ms: Math.round(performance.now() - started) };
  } catch (error) {
    return { ...endpoint, error: String(error?.message || error), ms: Math.round(performance.now() - started) };
  }
}

const results = [];
for (const endpoint of ENDPOINTS) results.push(await timeEndpoint(endpoint));

let bundle = { skipped: 'dist not built' };
try {
  const output = execFileSync('node', ['frontend/scripts/perf-budget-check.mjs', '--dist'], {
    encoding: 'utf8',
    timeout: 120000,
  });
  bundle = { ok: true, output: output.trim().split('\n').slice(-3) };
} catch (error) {
  bundle = { ok: false, output: String(error.stdout || error.message).trim().split('\n').slice(-3) };
}

const report = { at: new Date().toISOString(), base, endpoints: results, bundle };
console.log(JSON.stringify(report, null, 2));
if (out) writeFileSync(out, JSON.stringify(report, null, 2));

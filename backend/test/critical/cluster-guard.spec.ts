/*
 * ADR04 cluster guard (closure item 5): a second process instance
 * (NODE_APP_INSTANCE > 0, as PM2 cluster sets it) without REDIS_URL
 * splits the in-process auth cache, login limiter and job queue.
 * Production startup must refuse; development/test startup warns.
 * Single instance and REDIS_URL-backed instances boot unchanged.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertClusterGuard, evaluateClusterGuard } from '../../src/config/cluster-guard';

// Single instance shapes: unset, 0, garbage, negative — all ok.
for (const env of [
  {},
  { NODE_APP_INSTANCE: '0', NODE_ENV: 'production' },
  { NODE_APP_INSTANCE: 'garbage', NODE_ENV: 'production' },
  { NODE_APP_INSTANCE: '-1', NODE_ENV: 'production' },
  { NODE_APP_INSTANCE: '', NODE_ENV: 'production' },
]) {
  assert.equal(evaluateClusterGuard(env).action, 'ok', `single instance must boot: ${JSON.stringify(env)}`);
  assertClusterGuard(env, () => assert.fail('single instance must not warn'));
}

// Multi-instance with REDIS_URL: ok in production too.
assert.equal(
  evaluateClusterGuard({ NODE_APP_INSTANCE: '2', REDIS_URL: 'redis://127.0.0.1:6379', NODE_ENV: 'production' }).action,
  'ok',
);

// Multi-instance without REDIS_URL in production: throw, naming both vars.
for (const env of [
  { NODE_APP_INSTANCE: '1', NODE_ENV: 'production' },
  { NODE_APP_INSTANCE: '3', REDIS_URL: '   ', NODE_ENV: 'production' },
]) {
  assert.equal(evaluateClusterGuard(env).action, 'throw');
  assert.throws(() => assertClusterGuard(env), /NODE_APP_INSTANCE=\d+ without REDIS_URL/);
}

// Multi-instance without REDIS_URL outside production: warn, never throw.
for (const nodeEnv of ['development', 'test', undefined]) {
  const warnings: string[] = [];
  const verdict = assertClusterGuard({ NODE_APP_INSTANCE: '1', NODE_ENV: nodeEnv }, (message) =>
    warnings.push(message),
  );
  assert.equal(verdict.action, 'warn');
  assert.equal(warnings.length, 1, 'exactly one startup warning');
  assert.match(warnings[0], /ADR04/);
  assert.match(warnings[0], /REDIS_URL/);
}

// Wiring: main.ts runs the guard at bootstrap, before NestFactory.create
// builds any in-process state.
const mainSource = readFileSync(join(__dirname, '..', '..', 'src', 'main.ts'), 'utf8');
const guardAt = mainSource.indexOf('assertClusterGuard();');
const nestAt = mainSource.indexOf('NestFactory.create');
assert.ok(guardAt !== -1, 'main.ts must call assertClusterGuard() at startup');
assert.ok(nestAt !== -1 && guardAt < nestAt, 'cluster guard must run before NestFactory.create');

console.log('cluster-guard.spec.ts OK (ADR04 warn/throw matrix + startup wiring)');

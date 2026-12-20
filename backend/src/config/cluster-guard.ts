/**
 * ADR04 cluster guard (startup).
 *
 * PM2 cluster mode (or any multi-instance runner) sets NODE_APP_INSTANCE
 * per worker (0, 1, 2, ...). Auth cache, the login limiter and the job
 * queue live in process memory (ARCHITECTURE_INVARIANTS O13 / AGENTS
 * 1-c), so a second instance without a shared store silently splits
 * that state: a login limit counted on instance 0 is invisible to
 * instance 1, and queued jobs can run twice. REDIS_URL is the shared
 * store that makes multi-instance safe.
 *
 * Policy: instance > 0 without REDIS_URL warns at startup in
 * development/test and refuses to boot in production. A single
 * instance (unset, 0, or unparseable) and any instance with REDIS_URL
 * set boot unchanged — the warn-default posture of the tenant guard is
 * untouched by this guard.
 */

export interface ClusterGuardEnv {
  NODE_APP_INSTANCE?: string;
  REDIS_URL?: string;
  NODE_ENV?: string;
}

export type ClusterGuardAction = 'ok' | 'warn' | 'throw';

export interface ClusterGuardVerdict {
  action: ClusterGuardAction;
  instance: number;
  message: string;
}

export function evaluateClusterGuard(env: ClusterGuardEnv = process.env): ClusterGuardVerdict {
  const parsed = Number.parseInt(String(env.NODE_APP_INSTANCE ?? '').trim(), 10);
  const instance = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  const hasRedis = Boolean(String(env.REDIS_URL ?? '').trim());
  if (instance === 0 || hasRedis) {
    return { action: 'ok', instance, message: '' };
  }
  const message =
    `ClusterGuard (ADR04): NODE_APP_INSTANCE=${instance} without REDIS_URL — ` +
    'auth cache, login limiter and job queue are in-process memory and would split across instances. ' +
    'Set REDIS_URL for multi-instance runs, or run a single instance.';
  return { action: env.NODE_ENV === 'production' ? 'throw' : 'warn', instance, message };
}

/**
 * Startup enforcement: throws in production, warns otherwise.
 * `warn` is injectable so specs capture the warning without a logger.
 */
export function assertClusterGuard(
  env: ClusterGuardEnv = process.env,
  warn: (message: string) => void = (message) => console.warn(message),
): ClusterGuardVerdict {
  const verdict = evaluateClusterGuard(env);
  if (verdict.action === 'throw') {
    throw new Error(verdict.message);
  }
  if (verdict.action === 'warn') {
    warn(verdict.message);
  }
  return verdict;
}

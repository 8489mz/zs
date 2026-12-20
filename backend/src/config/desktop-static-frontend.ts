import { existsSync } from 'fs';
import { join } from 'path';
import { isDesktopRuntimeMode } from './app-mode';

/**
 * LAN server same-origin frontend (Desktop Pack): when the desktop backend
 * runs as lan_server, shop browsers must load the app from the same origin
 * as the API so HttpOnly Lax cookies work over plain HTTP on the LAN.
 * Cloud SaaS never serves the SPA from the API process.
 */
export function shouldServeFrontendDist(appMode: unknown, runtimeMode: unknown): boolean {
  return isDesktopRuntimeMode(appMode) && String(runtimeMode || '') === 'lan_server';
}

export function frontendDistCandidates(env: NodeJS.ProcessEnv, baseDir: string, cwd: string): string[] {
  return [
    env.FRONTEND_DIST_DIR || '',
    join(baseDir, '..', '..', 'frontend', 'dist'),
    join(baseDir, '..', '..', '..', 'dist'),
    join(cwd, 'frontend', 'dist'),
    join(cwd, '..', 'frontend', 'dist'),
  ].filter(Boolean);
}

export function resolveFrontendDistDir(
  env: NodeJS.ProcessEnv = process.env,
  baseDir: string = __dirname,
  cwd: string = process.cwd(),
): string | null {
  for (const candidate of frontendDistCandidates(env, baseDir, cwd)) {
    if (existsSync(join(candidate, 'index.html'))) return candidate;
  }
  return null;
}

/** SPA fallback only for browser navigations, never API/health/asset misses. */
export function isSpaFallbackPath(method: string, urlPath: string): boolean {
  if (method !== 'GET') return false;
  if (urlPath.startsWith('/api/') || urlPath === '/api') return false;
  if (/\.[a-z0-9]{2,8}$/i.test(urlPath)) return false;
  return true;
}

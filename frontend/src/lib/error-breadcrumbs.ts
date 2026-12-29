/**
 * Lightweight, zero-dependency in-memory breadcrumb ring buffer (max 5 items).
 * Stores ONLY normalized routes and API method/path/status — strictly zero
 * request bodies, zero query parameters, zero tokens, and zero customer PII.
 */

export interface ErrorBreadcrumb {
  kind: 'route' | 'api' | 'action';
  label: string;
  status?: number;
}

const MAX_BREADCRUMBS = 5;
const ring: ErrorBreadcrumb[] = [];

function normalizeBreadcrumbPath(raw: string): string {
  const clean = String(raw || '').trim();
  if (!clean) return '/';
  let path = clean;
  const hashIdx = path.indexOf('#/');
  if (hashIdx >= 0) {
    path = path.slice(hashIdx + 1);
  } else if (/^https?:\/\//i.test(path)) {
    try {
      const parsed = new URL(path);
      path = parsed.hash && parsed.hash.startsWith('#/') ? parsed.hash.slice(1) : parsed.pathname;
    } catch {
      // fall through
    }
  }
  path = path.split('?')[0].split('#')[0].trim() || '/';
  if (!path.startsWith('/')) path = `/${path}`;
  return path
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':uuid')
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .slice(0, 100);
}

export function recordBreadcrumb(crumb: ErrorBreadcrumb): void {
  if (!crumb.label) return;
  const last = ring[ring.length - 1];
  if (last && last.kind === crumb.kind && last.label === crumb.label && last.status === crumb.status) {
    return;
  }
  ring.push(crumb);
  if (ring.length > MAX_BREADCRUMBS) {
    ring.shift();
  }
}

export function recordRouteBreadcrumb(rawLocation: string): void {
  const route = normalizeBreadcrumbPath(rawLocation);
  recordBreadcrumb({ kind: 'route', label: route });
}

export function recordApiBreadcrumb(method: string, path: string, status: number): void {
  const normalized = normalizeBreadcrumbPath(path);
  if (/^\/api\/(?:v1\/)?logs(?:\/|$)/i.test(normalized)) return;
  const upperMethod = String(method || 'GET').toUpperCase().slice(0, 10);
  recordBreadcrumb({
    kind: 'api',
    label: `${upperMethod} ${normalized}`,
    status,
  });
}

export function getErrorBreadcrumbs(): ErrorBreadcrumb[] {
  return ring.slice(-MAX_BREADCRUMBS);
}

export function resetErrorBreadcrumbsForTests(): void {
  ring.length = 0;
}

import { normalizeAppPath } from '@/stores/tabs-store';
import { navigationItems } from '@/app/router/registry';
import { resolveAutoBreadcrumbs } from '@/shared/layout/breadcrumbs.helper';

export function resolveRouteMetadata(pathname: string): { title: string; iconKey: string } {
  const cleanPath = normalizeAppPath(pathname);

  // If dashboard / root
  if (cleanPath === '/dashboard') {
    return {
      title: 'الرئيسية',
      iconKey: 'dashboard',
    };
  }

  // 1. Direct match in registry navigation items (exact match takes precedence over activePaths fallback)
  const exactMatch = navigationItems.find((item) => {
    const itemNorm = normalizeAppPath(item.to);
    return itemNorm === cleanPath || itemNorm.split('?')[0] === cleanPath.split('?')[0];
  });
  const directMatch = exactMatch || navigationItems.find((item) => {
    return item.activePaths?.some((p) => normalizeAppPath(p) === cleanPath);
  });

  if (directMatch) {
    return {
      title: directMatch.label,
      iconKey: directMatch.key,
    };
  }

  // 2. Resolve via automated breadcrumbs
  const crumbs = resolveAutoBreadcrumbs(pathname, []);
  if (crumbs && crumbs.length > 0) {
    const lastCrumb = crumbs[crumbs.length - 1];
    const rootSegment = cleanPath.replace(/^\//, '').split('/')[0] || 'dashboard';
    return {
      title: lastCrumb.label || 'صفحة',
      iconKey: rootSegment,
    };
  }

  return {
    title: 'الرئيسية',
    iconKey: 'dashboard',
  };
}

export function openExternalWindow(routePath: string) {
  try {
    const electronRuntime = (window as any).electronRuntime;
    const electronAPI = (window as any).electronAPI;

    if (electronRuntime?.openNewWindow) {
      electronRuntime.openNewWindow(routePath);
      return;
    }
    if (electronAPI?.openNewWindow) {
      electronAPI.openNewWindow(routePath);
      return;
    }

    const isElectron = Boolean(electronAPI) || window.navigator.userAgent.toLowerCase().includes('electron');
    const targetUrl = isElectron
      ? `${window.location.origin}${window.location.pathname}#${routePath.replace(/^#?\/?/, '/')}`
      : routePath;

    window.open(targetUrl, '_blank', 'width=1280,height=800,menubar=no,toolbar=no');
  } catch (e) {
    window.open(routePath, '_blank');
  }
}

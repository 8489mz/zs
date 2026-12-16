import type { QueryClient } from '@tanstack/react-query';
import { clearDashboardOverviewCache } from './dashboard-overview-cache';

export async function clearQueryClientData(queryClient: QueryClient) {
  try {
    await queryClient.cancelQueries();
  } catch {
    // Ignore cancellation errors during auth/session transitions.
  }
  queryClient.clear();
  // Drop the identity-bound dashboard placeholder on every auth switch
  // (login, logout, bootstrap reset, impersonation) so money figures
  // never cross users. Safe on impersonation: only the local session
  // fallback must never be cleared on this path.
  clearDashboardOverviewCache();
}

export async function resetAuthenticatedClient(queryClient: QueryClient, clearSession: () => void) {
  await clearQueryClientData(queryClient);
  // NOTE: the local session fallback is deliberately NOT cleared here —
  // impersonation writes the new session id before calling this reset.
  clearSession();
}

import type { QueryClient } from '@tanstack/react-query';
import { clearDashboardOverviewCache } from './dashboard-overview-cache';
import { purgeUserScopedClientState } from './user-scoped-state';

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
  // INV-CORE5-SHARED-DEVICE-ISOLATION: purge the previous user's
  // local/session state on every auth switch (logout, impersonation,
  // tenant switch), preserving unsynced offline money evidence and
  // the session fallback keys below.
  purgeUserScopedClientState({ preserveUnsyncedOutbox: true });
  // NOTE: the local session fallback is deliberately NOT cleared here —
  // impersonation writes the new session id before calling this reset.
  clearSession();
}

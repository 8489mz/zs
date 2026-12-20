import type { ReactNode } from 'react';

/**
 * Pass-through: activation gating is owned by the backend ActivationService
 * and the router AppGateGuard (which reads /api/activation/status). The old
 * frontend license-key check (fixed salt) was removed in the Desktop Pack —
 * a client-side check is bypassable and must never be the authority.
 */
export function ActivationGuard({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

// Desktop activation is verified ONLY by the backend ActivationService
// (signed license, live HWID, monotonic clock). The frontend never checks a
// license key and holds no salt/secret; it only reads backend status.
export interface ActivationStatus {
  deploymentMode: 'desktop' | 'server';
  activationRequired: boolean;
  activated: boolean;
  setupRequired: boolean;
  machineId: string | null;
  requestCode?: string | null;
  componentCount?: number;
  activationMode?: 'licensed' | 'legacy_exempt' | 'legacy_grace' | 'unenforced' | 'required';
  graceDaysRemaining?: number | null;
  graceEndsAt?: string | null;
  clockRolledBack?: boolean;
  customerName: string | null;
  expiresAt: string | null;
  plan: string | null;
  features: string[];
  maxBranches: number | null;
  maxDevices: number | null;
}

export async function fetchActivationStatus(): Promise<ActivationStatus | null> {
  try {
    const response = await fetch('/api/activation/status');
    if (!response.ok) return null;
    return (await response.json()) as ActivationStatus;
  } catch {
    return null;
  }
}

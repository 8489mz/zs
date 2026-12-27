export type ActivationMode = 'licensed' | 'legacy_exempt' | 'legacy_grace' | 'unenforced' | 'required';

export interface ActivationStatusResponse {
  deploymentMode: 'desktop' | 'server';
  activationRequired: boolean;
  activated: boolean;
  setupRequired: boolean;
  machineId: string | null;
  requestCode?: string | null;
  componentCount?: number;
  activationMode?: ActivationMode;
  graceDaysRemaining?: number | null;
  graceEndsAt?: string | null;
  clockRolledBack?: boolean;
  customerName: string | null;
  activatedAt: string | null;
  expiresAt: string | null;
  plan?: string | null;
  features?: string[];
  maxBranches?: number | null;
  maxDevices?: number | null;
}

export interface ActivationInitializePayload {
  storeName: string;
  theme?: string;
  uiLanguage?: 'ar' | 'en' | string;
  branchName: string;
  branchCode?: string;
  locationName: string;
  locationCode?: string;
  adminDisplayName: string;
  adminUsername: string;
  adminPassword: string;
  businessIndustry?: string;
  initialSettings?: Record<string, unknown>;
}

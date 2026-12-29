import { isDesktopRuntimeMode } from './app-mode';

/**
 * Desktop scheduler isolation (Desktop Pack): background jobs that only make
 * sense on the cloud SaaS server (Telegram owner alerts, marketplace sync,
 * storefront reservations, maritime automation) must never run in
 * SELF_CONTAINED desktop mode — they burn CPU/network on weak shop PCs and
 * fail noisily offline. Local business schedulers (fixed assets, installment
 * interest, reordering, backup, accounting integrity) stay enabled offline.
 */
export const CLOUD_ONLY_SCHEDULERS = [
  'owner-alert-scheduler',
  'owner-alert-outbox-worker',
  'marketplace-sync-repricing',
  'storefront-reservation-scheduler',
  'maritime-automation-scheduler',
  'telegram-alerts',
  'system-error-digest-worker',
] as const;

export type CloudOnlyScheduler = (typeof CLOUD_ONLY_SCHEDULERS)[number];

export function isCloudOnlySchedulerEligible(
  _name: CloudOnlyScheduler,
  appMode: unknown = process.env.APP_MODE,
): boolean {
  return !isDesktopRuntimeMode(appMode);
}

/** Lighter cadence on desktop for housekeeping jobs that stay enabled. */
export function desktopIntervalMs(cloudMs: number, desktopMs: number, appMode: unknown = process.env.APP_MODE): number {
  return isDesktopRuntimeMode(appMode) ? desktopMs : cloudMs;
}

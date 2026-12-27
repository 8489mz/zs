/**
 * Deploy fast-path boot gates (DEPLOY-14).
 *
 * schedulersDisabled(): the general scheduler kill-switch. The
 * deploy preflight passes DISABLE_SCHEDULERS=true inline so the
 * staged build can prove health beside the live build without
 * firing background writers (db-maintenance at 5s, accounting
 * recovery at 20s, ...). Default behaviour is unchanged: unset
 * or any value other than 'true' keeps every scheduler running.
 *
 * isPreflightBoot(): a SEPARATE, deploy-only gate for the two
 * startup hooks that write at boot (bootstrap-admin integrity,
 * offline-releases manifest sync). It is deliberately not
 * DISABLE_SCHEDULERS: that is a general operating switch, and if
 * it ever stayed set in production it would silently disable
 * platform-account protection. ZS_PREFLIGHT=1 is passed inline
 * on the preflight command only, never exported and never
 * written to .env, so a real boot always runs both hooks.
 */
export function schedulersDisabled(): boolean {
  return process.env.DISABLE_SCHEDULERS === 'true';
}

export function isPreflightBoot(): boolean {
  return process.env.ZS_PREFLIGHT === '1';
}

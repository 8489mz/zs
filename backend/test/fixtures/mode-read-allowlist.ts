/*
 * Direct APP_MODE / IS_ELECTRON / PORTABLE_MODE reads that existed when
 * desktop-mode-isolation-guard.spec.ts was added. Counts only go down:
 * new code asks isDesktopRuntimeMode() (src/config/app-mode.ts).
 */
type Pin = { reads: number; reason: string };

const pin = (reads: number, reason: string): Pin => ({ reads, reason });

export const MODE_READ_ALLOWLIST: Record<string, Pin> = {
  'boot-trace.ts': pin(1, 'startup marker printed before any module can be imported'),
  'main.ts': pin(3, 'Electron-only startup log lines and IPC, no behaviour decision for data'),
  'config/app.config.ts': pin(1, 'copies the validated mode into the config object'),
  'config/env.schema.ts': pin(8, 'environment validator that rejects conflicting mode flags'),
  'common/middleware/global-rate-limit.middleware.ts': pin(2, 'reads the mode name to pick rate limits'),
  'common/middleware/login-rate-limit.middleware.ts': pin(2, 'reads the mode name to pick login limits'),
  'common/utils/cors-options.util.ts': pin(1, 'LAN server origin rule is specific to SELF_CONTAINED'),
  'common/utils/owner-alert.port.ts': pin(2, 'belt and braces: any desktop flag keeps owner alerts off'),
  'core/auth/guards/session-auth.guard.ts': pin(5, 'passes the mode name into auth transport rules'),
  'core/auth/services/bootstrap-admin.service.ts': pin(2, 'first-admin bootstrap differs per mode name'),
  'core/auth/services/session.service.ts': pin(4, 'desktop session rule; cloud stays excluded explicitly'),
  'core/auth/utils/tenant-boundary.ts': pin(1, 'default parameter, compared by the caller helper'),
  'core/health/runtime-health.controller.ts': pin(1, 'reports the runtime mode to the client'),
  'core/tenant-transfer/protected-tenant-target.ts': pin(1, 'default parameter for the transfer target rule'),
  'modules/accounting/services/accounting-integrity-scheduler.service.ts': pin(
    1,
    'belt and braces: platform report off on any desktop flag',
  ),
  'modules/activation/activation.service.ts': pin(1, 'licensing module, owned by the activation branch'),
  'modules/maritime-freight/maritime-freight-rfq-bids.service.ts': pin(1, 'simulation allowed outside cloud only'),
  'modules/saas-admin/developer.controller.ts': pin(2, 'passes the mode name into the developer panel gate'),
  'modules/sales/services/pos-terminal/pos-terminal-charges.ts': pin(3, 'terminal simulation refused in cloud'),
  'modules/sales/services/pos-terminal/pos-terminal-connection.ts': pin(1, 'terminal simulation refused in cloud'),
  'modules/sales/services/pos-terminal/pos-terminal-payments.ts': pin(3, 'terminal simulation refused in cloud'),
  'modules/sessions/password-reset.service.ts': pin(2, 'standalone reset path, takes an injected env object'),
  'modules/sessions/sessions.controller.ts': pin(13, 'passes the mode name into cookie and transport helpers'),
  'modules/settings/services/diagnostics-scheduler.service.ts': pin(1, 'stays off on the central cloud server'),
  'modules/settings/services/offline-releases/offline-releases-zip-version.ts': pin(1, 'exact desktop packaging mode'),
  'modules/settings/services/settings-backup.service.ts': pin(2, 'desktop default folder and cloud encrypted path'),
};

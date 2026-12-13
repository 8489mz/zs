import * as path from 'path';

// INV-DESKTOP-LOGS-ONE-FOLDER: every desktop log lives in the single
// runtime/logs folder next to the program (renderer.log, backend.log,
// electron.log, postgresql.log, system-errors.log, launcher-*.log,
// update-spawn.log). Electron main owns that folder and passes it to the
// backend as ZS_LOGS_DIR; the derivations below only cover a backend
// started without it. Non-desktop runs keep the cwd-relative logs folder.
export function resolveLogsDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  if (env.ZS_LOGS_DIR) {
    return env.ZS_LOGS_DIR;
  }
  if (env.ELECTRON_EXE_PATH) {
    const p = pathFor(env.ELECTRON_EXE_PATH);
    return p.join(p.dirname(env.ELECTRON_EXE_PATH), 'runtime', 'logs');
  }
  if (env.Z_DATA_DIR) {
    const p = pathFor(env.Z_DATA_DIR);
    return p.resolve(env.Z_DATA_DIR, '..', 'logs');
  }
  const baseDir = cwd.endsWith('backend') ? path.join(cwd, '..') : cwd;
  return path.join(baseDir, 'logs');
}

function pathFor(value: string): typeof path {
  // Desktop paths arrive in Windows form even when this code is exercised
  // by specs on Linux; parse them with the matching path flavour.
  return value.includes('\\') ? path.win32 : path;
}

import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface DetachedUpdaterLaunchResult {
  pid: number;
  command: string;
  method: 'win32-start-process' | 'posix-detached-spawn';
}

const STRIPPED_ELECTRON_BACKEND_ENV_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'NODE_OPTIONS',
  'NODE_COMPILE_CACHE',
] as const;

/**
 * Strips Electron forked-backend runtime variables (especially `ELECTRON_RUN_AS_NODE=1`)
 * before launching `ApplyAndRestart.ps1`. If inherited by the updater, relaunching
 * `ZSystems POS.exe` boots Electron in headless Node CLI mode and exits immediately
 * with status 0 instead of starting the desktop application.
 */
export function buildSanitizedUpdaterEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(sanitized)) {
    if (STRIPPED_ELECTRON_BACKEND_ENV_KEYS.some((blocked) => blocked.toLowerCase() === key.toLowerCase())) {
      delete sanitized[key];
    }
  }
  return { ...sanitized, ...extraEnv };
}

/**
 * Resolves the canonical Windows PowerShell 5.1 executable path so launching
 * never depends on an altered PATH inside packaged Electron environments.
 */
export function resolveWindowsPowerShellPath(): string {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const canonical = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (process.platform === 'win32' && fs.existsSync(canonical)) {
    return canonical;
  }
  return 'powershell.exe';
}

/**
 * Builds a UTF-16LE Base64 `-EncodedCommand` bootstrapper that uses PowerShell's
 * `Start-Process -WindowStyle Hidden -PassThru` to spawn `ApplyAndRestart.ps1`.
 *
 * Why this is mandatory on Windows:
 * Node.js / libuv `spawn('powershell.exe', ..., { detached: true })` passes
 * `DETACHED_PROCESS` to `CreateProcessW`. Windows PowerShell 5.1 (`ConsoleHost`)
 * immediately exits silently with code 0 (~200ms) when created with `DETACHED_PROCESS`
 * without executing `-File`. `Start-Process -WindowStyle Hidden` creates a detached
 * hidden console (`CREATE_NEW_CONSOLE` + `SW_HIDE`) so `ApplyAndRestart.ps1` actually
 * executes and survives both backend `process.exit(0)` and Electron `app.quit()`.
 *
 * Paths are passed strictly via environment variables (`ZS_UPDATER_PSEXE`,
 * `ZS_UPDATER_SCRIPT`, `ZS_UPDATER_ROOT`) and explicitly double-quoted so spaces,
 * parentheses, and Arabic directory names never suffer PowerShell quoting bugs.
 */
export function buildDetachedPowerShellBootstrapCommand(): string {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "function Quote-Arg([string]$v) { return '\"' + ($v -replace '\"', '\\\"') + '\"' }",
    '$argsStr = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File $(Quote-Arg $env:ZS_UPDATER_SCRIPT) -PortableRoot $(Quote-Arg $env:ZS_UPDATER_ROOT)"',
    '$p = Start-Process -FilePath $env:ZS_UPDATER_PSEXE -ArgumentList $argsStr -WorkingDirectory $env:ZS_UPDATER_ROOT -WindowStyle Hidden -PassThru',
    'if (-not $p -or -not $p.Id) { throw "Start-Process did not return a child PID" }',
    'Write-Output $p.Id',
  ].join('; ');
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * Spawns `ApplyAndRestart.ps1` detached from the current backend/Electron process tree
 * and verifies that the OS assigned a live child PID before returning.
 */
export function spawnDetachedApplyScript(applyScript: string, portableRoot: string): DetachedUpdaterLaunchResult {
  if (process.platform === 'win32') {
    const psExe = resolveWindowsPowerShellPath();
    const encoded = buildDetachedPowerShellBootstrapCommand();
    const displayCommand = `${psExe} -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${applyScript}" -PortableRoot "${portableRoot}" (via Start-Process)`;

    const res = spawnSync(
      psExe,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      {
        cwd: portableRoot,
        windowsHide: true,
        encoding: 'utf8',
        env: buildSanitizedUpdaterEnv(process.env, {
          ZS_UPDATER_PSEXE: psExe,
          ZS_UPDATER_SCRIPT: applyScript,
          ZS_UPDATER_ROOT: portableRoot,
        }),
        timeout: 15_000,
      },
    );

    if (res.error) {
      throw new Error(`Could not launch the offline updater launcher: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const stderrSummary = String(res.stderr || res.stdout || '')
        .trim()
        .slice(0, 400);
      throw new Error(
        `Offline updater launcher exited with code ${res.status ?? 'null'}${stderrSummary ? `: ${stderrSummary}` : ''}`,
      );
    }

    const lines = String(res.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const pidText = [...lines].reverse().find((line) => /^\d+$/.test(line));
    const pid = pidText ? Number.parseInt(pidText, 10) : 0;
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new Error(
        `Offline updater launcher did not return a valid child PID (stdout=${String(res.stdout || '')
          .trim()
          .slice(0, 200)})`,
      );
    }

    return {
      pid,
      command: displayCommand,
      method: 'win32-start-process',
    };
  }

  const psArgs = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-WindowStyle',
    'Hidden',
    '-File',
    applyScript,
    '-PortableRoot',
    portableRoot,
  ];
  const ps = spawn('powershell.exe', psArgs, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: portableRoot,
    env: buildSanitizedUpdaterEnv(process.env),
  });
  if (!ps.pid) {
    throw new Error('Could not launch the offline updater process');
  }
  ps.on('error', (error) => console.error('[OfflineUpdate] Updater process launch failed:', error));
  ps.unref();

  return {
    pid: ps.pid,
    command: `powershell.exe ${psArgs.join(' ')}`,
    method: 'posix-detached-spawn',
  };
}

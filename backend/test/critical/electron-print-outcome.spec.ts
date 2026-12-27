/*
 * Behaviour of the Electron print helpers, run with node (no Electron, no
 * PowerShell, no printer): a job is sent again only when it is certain that
 * nothing was sent, and two thermal documents never share the render window
 * at the same time.
 */
import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';

const ELECTRON = path.resolve(__dirname, '../../../frontend/electron');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plain .cjs helper under test
const { createSpoolRunner } = require(path.join(ELECTRON, 'thermal-spool-runner.cjs'));
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plain .cjs helper under test
const { createSilentPrinter } = require(path.join(ELECTRON, 'silent-print.cjs'));

type DaemonMode = 'ok' | 'error' | 'silent' | 'exit' | 'write-fails' | 'write-throws' | 'never-ready';

function fakePowershell(mode: DaemonMode, oneShot: Partial<Record<'killed' | 'code', unknown>> | null = null) {
  const calls = { daemonJobs: 0, oneShot: 0, spawned: [] as any[] };
  const spawn = () => {
    const proc: any = new EventEmitter();
    proc.killed = false;
    proc.exitCode = null;
    proc.kill = () => {
      proc.killed = true;
    };
    proc.stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
    proc.stderr = new EventEmitter();
    proc.stdin = {
      write: (_line: string, _enc: string, done?: (err?: Error) => void) => {
        if (mode === 'write-throws') throw new Error('write EOF');
        if (mode === 'write-fails') return void setImmediate(() => done?.(new Error('EPIPE')));
        calls.daemonJobs += 1;
        setImmediate(() => {
          done?.();
          if (mode === 'ok') proc.stdout.emit('data', '@@ZS_PRINT_OK@@:1\n');
          if (mode === 'error') proc.stdout.emit('data', '@@ZS_PRINT_ERR@@:no printer\n');
          if (mode === 'exit') proc.emit('exit');
        });
      },
    };
    calls.spawned.push(proc);
    setImmediate(() => {
      if (mode === 'never-ready') proc.emit('exit');
      else proc.stdout.emit('data', '@@ZS_DAEMON_READY@@\n');
    });
    return proc;
  };
  const execFile = (_file: string, _args: string[], _opts: unknown, cb: (e: any, o: string, s: string) => void) => {
    calls.oneShot += 1;
    setImmediate(() => (oneShot ? cb(Object.assign(new Error('failed'), oneShot), '', '') : cb(null, 'OK:1', '')));
  };
  return { calls, spawn, execFile };
}

const fakeFs = { writeFileSync: () => undefined, existsSync: () => false, unlinkSync: () => undefined };

function runner(shell: ReturnType<typeof fakePowershell>) {
  return createSpoolRunner({
    spawn: shell.spawn,
    execFile: shell.execFile,
    fs: fakeFs,
    platform: 'win32',
    daemonScript: '',
    oneShotScript: '',
  });
}

async function testSpoolOutcomes(): Promise<void> {
  const cases: Array<[DaemonMode, { ok: boolean; unknown?: boolean }, number]> = [
    ['ok', { ok: true }, 0],
    ['error', { ok: false }, 0],
    ['silent', { ok: false, unknown: true }, 0],
    ['exit', { ok: false, unknown: true }, 0],
    ['write-fails', { ok: true }, 1],
    ['write-throws', { ok: true }, 1],
    ['never-ready', { ok: true }, 1],
  ];
  for (const [mode, expected, oneShots] of cases) {
    const shell = fakePowershell(mode);
    const spool = runner(shell);
    const result = await spool.run('manifest.json', 30);
    assert.equal(result.ok, expected.ok, `${mode}: ok`);
    assert.equal(Boolean(result.unknown), Boolean(expected.unknown), `${mode}: unknown`);
    assert.equal(shell.calls.oneShot, oneShots, `${mode}: second send`);
    spool.shutdown();
  }

  for (const [failure, unknown] of [
    [{ killed: true }, true],
    [{ code: 1 }, false],
    [{ code: 'ENOENT' }, false],
  ] as const) {
    const shell = fakePowershell('never-ready', failure);
    const result = await runner(shell).run('manifest.json', 30);
    assert.equal(result.ok, false);
    assert.equal(Boolean(result.unknown), unknown, `one-shot ${JSON.stringify(failure)}`);
  }
}

/* The exit of a daemon that was replaced must not fail the next daemon's job. */
async function testStaleDaemonExit(): Promise<void> {
  const shell = fakePowershell('silent');
  const spool = runner(shell);
  await spool.run('a.json', 20);
  const second = spool.run('b.json', 60);
  await new Promise((r) => setTimeout(r, 15));
  shell.calls.spawned[0].emit('exit');
  shell.calls.spawned[1].stdout.emit('data', '@@ZS_PRINT_OK@@:1\n');
  assert.equal((await second).ok, true);
  spool.shutdown();
}

type ChromiumMode = 'ok' | 'fail' | 'no-callback' | 'never-loads';

function fakeChromium(mode: ChromiumMode) {
  const state = { prints: 0, destroyed: 0 };
  class Window {
    dead = false;
    webContents: any = Object.assign(new EventEmitter(), {
      print: (_o: unknown, cb: (ok: boolean, reason?: string) => void) => {
        state.prints += 1;
        if (mode === 'ok') cb(true);
        if (mode === 'fail') cb(false, 'no printer');
      },
    });
    loadURL(): Promise<void> {
      if (mode !== 'never-loads') setImmediate(() => this.webContents.emit('did-finish-load'));
      return Promise.resolve();
    }
    isDestroyed(): boolean {
      return this.dead;
    }
    destroy(): void {
      this.dead = true;
      state.destroyed += 1;
    }
  }
  return { state, Window };
}

function printer(chromium: ReturnType<typeof fakeChromium>, thermal: any, platform = 'win32') {
  return createSilentPrinter({
    BrowserWindow: chromium.Window,
    platform,
    printThermalLabels: async () => thermal,
    printThermalReceipt: async () => thermal,
    watchdogMs: 120,
    log: { warn: () => undefined },
  });
}

async function testSilentPrint(): Promise<void> {
  const receipt = { html: '<p>x</p>', pageSize: 'receipt' };
  const label = { html: '<p>x</p>', pageSizeMm: { widthMm: 40, heightMm: 30 } };

  for (const options of [receipt, label]) {
    const unsure = fakeChromium('ok');
    const result = await printer(unsure, { ok: false, unknown: true, error: 't' }).print(options);
    assert.equal(result.unknown, true);
    assert.equal(unsure.state.prints, 0, 'unknown thermal outcome: no Chromium print');

    const failed = fakeChromium('ok');
    assert.equal((await printer(failed, { ok: false, error: 'x' }).print(options)).ok, true);
    assert.equal(failed.state.prints, 1, 'certain thermal failure still falls back');
  }

  const stuck = fakeChromium('no-callback');
  const lost = await printer(stuck, null, 'linux').print(receipt);
  assert.equal(lost.unknown, true, 'watchdog after print() was called');
  assert.equal(stuck.state.destroyed, 1);

  const unloaded = await printer(fakeChromium('never-loads'), null, 'linux').print(receipt);
  assert.equal(unloaded.ok, false);
  assert.ok(!unloaded.unknown, 'watchdog before print(): nothing was sent');

  const refused = await printer(fakeChromium('fail'), null, 'linux').print(receipt);
  assert.equal(refused.ok, false);
  assert.ok(!refused.unknown);

  assert.equal((await printer(fakeChromium('ok'), null).print({ html: ' ' })).ok, false);
}

/* Receipt and kitchen ticket at the same moment, plus the startup warm-up. */
async function testThermalRenderOrder(): Promise<void> {
  const runnerPath = require.resolve(path.join(ELECTRON, 'thermal-spool-runner.cjs'));
  const jobs: string[] = [];
  require.cache[runnerPath]!.exports = {
    createSpoolRunner: () => ({
      warm: () => undefined,
      shutdown: () => undefined,
      run: async () => {
        jobs.push('spooled');
        return { ok: true };
      },
    }),
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- plain .cjs helper under test
  const thermal = require(path.join(ELECTRON, 'thermal-label-printer.cjs'));
  const trail: string[] = [];
  let busy = '';
  class Window {
    webContents: any = Object.assign(new EventEmitter(), {
      setZoomFactor: () => undefined,
      executeJavaScript: async () => ({ hasDualCopies: false, singleHeight: 40 }),
      capturePage: async () => {
        trail.push(`capture:${busy}`);
        return { toPNG: () => Buffer.from('png') };
      },
    });
    loadURL(url: string): Promise<void> {
      busy = url.includes('receipt') ? 'receipt' : url.includes('kitchen') ? 'kitchen' : 'blank';
      trail.push(`load:${busy}`);
      setTimeout(() => this.webContents.emit('did-finish-load'), 5);
      return Promise.resolve();
    }
    setContentSize(): void {}
    isDestroyed(): boolean {
      return false;
    }
    destroy(): void {}
  }
  const job = (html: string) => thermal.printThermalReceiptOnWindows({ BrowserWindow: Window, html });
  const first = job('receipt');
  if (process.platform === 'win32') thermal.warmThermalSpooler(Window);
  await Promise.all([first, job('kitchen')]);
  const own = trail.filter((step) => step !== 'load:blank');
  assert.deepEqual(own, ['load:receipt', 'capture:receipt', 'load:kitchen', 'capture:kitchen']);
  assert.ok(trail.indexOf('load:blank') !== 1, 'warm-up never loads over a running job');
  assert.equal(jobs.length, 2);
  thermal.shutdownThermalSpooler();
}

async function main(): Promise<void> {
  await testSpoolOutcomes();
  await testStaleDaemonExit();
  await testSilentPrint();
  await testThermalRenderOrder();
  console.log('electron-print-outcome.spec: OK');
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

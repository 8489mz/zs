// Sends a prepared print manifest to the Windows spooler through PowerShell.
// A job is sent a second time only when it is certain that the first attempt
// sent nothing. When that cannot be known the result carries `unknown: true`.
const nodeFs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const UNKNOWN_TIMEOUT = 'Thermal print timed out';

function createSpoolRunner({
  daemonScript,
  oneShotScript,
  spawn = childProcess.spawn,
  execFile = childProcess.execFile,
  fs = nodeFs,
  platform = process.platform,
}) {
  let daemon = null;
  let ready = null;
  let scriptPath = null;
  let buffer = '';
  let activeJob = null;
  let jobQueue = Promise.resolve();

  function settleActive(result) {
    const settle = activeJob;
    activeJob = null;
    if (settle) settle(result);
  }

  // `proc` guards against late events of a daemon that was already replaced.
  function teardown(reason, proc = daemon) {
    if (proc !== daemon) return;
    settleActive({ ok: false, unknown: true, error: reason || 'Spool daemon exited' });
    daemon = null;
    ready = null;
    buffer = '';
    if (proc && !proc.killed) {
      try {
        proc.kill();
      } catch {}
    }
  }

  function readLine(line) {
    if (line.startsWith('@@ZS_PRINT_OK@@:')) {
      settleActive({ ok: true, output: line.replace('@@ZS_PRINT_OK@@:', 'OK:') });
    } else if (line.startsWith('@@ZS_PRINT_ERR@@:')) {
      settleActive({ ok: false, error: line.slice('@@ZS_PRINT_ERR@@:'.length).trim() || 'Thermal print failed' });
    }
  }

  function ensureDaemon() {
    if (platform !== 'win32') return Promise.resolve(null);
    if (daemon && !daemon.killed && ready) return ready;

    ready = new Promise((resolve) => {
      try {
        if (!scriptPath) scriptPath = path.join(os.tmpdir(), `zs-spool-daemon-${process.pid}.ps1`);
        fs.writeFileSync(scriptPath, '\uFEFF' + daemonScript, 'utf8');
        const proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        daemon = proc;
        buffer = '';
        let settled = false;
        let readyTimer = null;
        const settleReady = (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(readyTimer);
          resolve(value);
        };
        readyTimer = setTimeout(() => {
          teardown('Spool daemon startup timeout', proc);
          settleReady(null);
        }, 10000);

        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', (chunk) => {
          if (proc !== daemon) return;
          buffer += chunk;
          let newline = buffer.indexOf('\n');
          while (newline !== -1) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf('\n');
            if (line.includes('@@ZS_DAEMON_READY@@')) settleReady(proc);
            else readLine(line);
          }
        });
        // A broken pipe is also reported to the write callback below.
        proc.stdin.on?.('error', () => {});
        proc.on('error', (err) => {
          teardown(err && err.message ? err.message : 'Spool daemon spawn error', proc);
          settleReady(null);
        });
        proc.on('exit', () => {
          teardown('Spool daemon exited', proc);
          settleReady(null);
        });
      } catch {
        daemon = null;
        ready = null;
        resolve(null);
      }
    });
    return ready;
  }

  function runOneShot(manifestPath, timeoutMs) {
    return new Promise((resolve) => {
      const tempScriptPath = path.join(path.dirname(manifestPath), 'spool-thermal.ps1');
      try {
        fs.writeFileSync(tempScriptPath, '\uFEFF' + oneShotScript, 'utf8');
      } catch (err) {
        return resolve({ ok: false, error: String(err.message || err) });
      }
      const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
      args.push('-File', tempScriptPath, '-ManifestPath', manifestPath);
      execFile('powershell.exe', args, { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
        if (!error) return resolve({ ok: true, output: (stdout || '').trim() });
        // Killed by the timeout or a signal: the spooler may already have the job.
        const unknown = Boolean(error.killed || error.signal);
        const message = (stderr || error.message || 'Thermal print failed').trim();
        resolve({ ok: false, error: message, ...(unknown ? { unknown: true } : {}) });
      });
    });
  }

  // Resolves `notSent: true` only when the manifest never reached the daemon.
  function sendToDaemon(proc, manifestPath, timeoutMs) {
    return new Promise((resolve) => {
      let timer = null;
      const settle = (result) => {
        if (activeJob === settle) activeJob = null;
        clearTimeout(timer);
        resolve(result);
      };
      const notSent = (err) => {
        if (activeJob !== settle) return;
        activeJob = null;
        teardown(err && err.message ? err.message : 'Write failed', proc);
        settle({ ok: false, notSent: true });
      };
      activeJob = settle;
      timer = setTimeout(() => {
        teardown(UNKNOWN_TIMEOUT, proc);
        settle({ ok: false, unknown: true, error: UNKNOWN_TIMEOUT });
      }, timeoutMs);
      try {
        proc.stdin.write(`${manifestPath}\n`, 'utf8', (err) => {
          if (err) notSent(err);
        });
      } catch (err) {
        notSent(err);
      }
    });
  }

  function run(manifestPath, timeoutMs = 45000) {
    const job = jobQueue
      .catch(() => {})
      .then(async () => {
        const proc = await ensureDaemon();
        if (!proc || !proc.stdin || proc.killed) return runOneShot(manifestPath, timeoutMs);
        const result = await sendToDaemon(proc, manifestPath, timeoutMs);
        return result.notSent ? runOneShot(manifestPath, timeoutMs) : result;
      });
    jobQueue = job.catch(() => {});
    return job;
  }

  function warm() {
    void ensureDaemon();
  }

  function shutdown() {
    try {
      if (daemon && daemon.stdin && !daemon.killed) daemon.stdin.write('__EXIT__\n');
    } catch {}
    teardown('App shutting down');
    try {
      if (scriptPath && fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath);
    } catch {}
  }

  return { run, warm, shutdown };
}

module.exports = { createSpoolRunner };

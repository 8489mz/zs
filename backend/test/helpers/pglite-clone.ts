import { PGlite, type PGliteOptions } from '@electric-sql/pglite';

/*
 * G2 (CI speed): one empty PGlite template per process, cloned per spec.
 *
 * `new PGlite()` runs a full initdb (measured ~10-21s in the VM);
 * loading a dumpDataDir() snapshot of an already-initialised empty
 * cluster is ~2-3s. So the first freshPGlite() call in a process
 * boots ONE empty template, dumps it once, and every call (including
 * the first) returns an isolated clone via loadDataDir. Clones share
 * nothing writable: a table/row written in one clone is absent from
 * the next (pinned by test/critical/pglite-clone-isolation.spec.ts).
 *
 * Concurrent first calls share the single template-build promise, so
 * parallel specs in one process never boot the template twice. A
 * failed template build clears the cached promise so a later call
 * retries instead of re-throwing the same rejection forever.
 *
 * Options pass through to the clone constructor (e.g. extensions for
 * the full-migration boots); loadDataDir is owned by the clone and
 * cannot be overridden. Hand-DDL specs keep working unchanged: the
 * clone is a byte-identical empty cluster, just booted faster.
 *
 * Unclosed-clone watchdog: a cold `new PGlite()` left unclosed does
 * not keep the Node process alive, but a loadDataDir clone does (it
 * holds a file handle released only by close()). Specs that rely on
 * process exit instead of closing — including `db.destroy()` before
 * any Kysely query, which is a no-op and never closes the pg — would
 * hang until the runner watchdog. So live clones are tracked and
 * auto-closed once the spec is provably done with them; the process
 * then exits naturally. The auto-close is logged to stderr, never
 * silent.
 *
 * "Provably done" needs all three, because each alone misfires:
 *  1. No clone operation in flight. Every async entry point
 *     (query/exec/sql/describeQuery/transaction/runExclusive/listen/
 *     unlisten/dumpDataDir) is wrapped with an in-flight counter and
 *     a last-activity stamp. A query executing in the WASM engine
 *     leaves no addressed socket, timer or request handle behind —
 *     the event loop looks idle while it runs, which is exactly how
 *     the first watchdog version (loop-idle for ~1s) closed clones
 *     mid-spec under parallel contention ("PGlite is closed" in 27
 *     spec logs of the first full local run). The transaction()
 *     wrapper stays in flight for the whole callback, so tx.query
 *     calls that bypass the pg wrapper are covered too. Activity is
 *     tracked globally across clones, not per clone: the spec
 *     process is the unit of work, and closing clone A while the
 *     spec is busy on clone B is still cutting the spec off.
 *  2. No clone activity for IDLE_WINDOW_MS. Between operations a
 *     working spec can sit in handle-less async work, and under CPU
 *     contention it may simply not be scheduled for a while; a
 *     generous window (only a handful of specs actually leak a
 *     clone to process exit, so the window costs little) keeps the
 *     watchdog from mistaking starvation for completion.
 *  3. The event loop itself idle (no timers, servers, child
 *     processes, addressed sockets or pending requests), so a spec
 *     waiting on anything outside the clones is never cut off.
 * Pure-JS/microtask work cannot be pre-empted by the timer either.
 *
 * Starvation guard: under parallel-shard CPU contention a working
 * spec can go >IDLE_WINDOW_MS without a clone operation while it is
 * simply not scheduled (e.g. between bcrypt compares in
 * purchase-manager-approval.spec.ts, whose clone was auto-closed
 * mid-spec and whose next query then failed uncoded). The watchdog
 * tick itself is starved in that state, so a tick that fires far
 * later than its interval proves contention, not completion: it
 * resets the idle window instead of closing anything.
 */

let templateDumpPromise: Promise<Blob | File> | null = null;

function templateDump(): Promise<Blob | File> {
  if (!templateDumpPromise) {
    templateDumpPromise = (async () => {
      const template = new PGlite();
      try {
        await template.waitReady;
        return await template.dumpDataDir('none');
      } finally {
        await template.close().catch(() => undefined);
      }
    })().catch((error) => {
      templateDumpPromise = null;
      throw error;
    });
  }
  return templateDumpPromise;
}

const IDLE_WINDOW_MS = 10_000;

const liveClones = new Set<PGlite>();
let watchdog: NodeJS.Timeout | null = null;
let inFlight = 0;
let lastActivityAt = Date.now();

function touch(): void {
  lastActivityAt = Date.now();
}

function loopIsIdle(): boolean {
  const proc = process as unknown as {
    _getActiveHandles?: () => unknown[];
    _getActiveRequests?: () => unknown[];
  };
  if (typeof proc._getActiveHandles !== 'function') return false;
  if ((proc._getActiveRequests?.() ?? []).length > 0) return false;
  for (const handle of proc._getActiveHandles()) {
    if (handle === watchdog) continue;
    const h = handle as { constructor?: { name?: string }; remoteAddress?: string; localAddress?: string };
    // Address-less sockets are stdio pipes and PGlite's internal
    // socket pair; anything else (timers, servers, child processes,
    // addressed/network sockets) means the spec is still working.
    if (h.constructor?.name === 'Socket' && !h.remoteAddress && !h.localAddress) continue;
    return false;
  }
  return true;
}

const WATCHDOG_TICK_MS = 250;
/** A tick this late means the process was starved, not finished. */
const WATCHDOG_STARVED_TICK_MS = 2_000;
let lastWatchdogTickAt = 0;

function startWatchdog(): void {
  if (watchdog) return;
  lastWatchdogTickAt = Date.now();
  watchdog = setInterval(() => {
    const now = Date.now();
    const tickDelayMs = now - lastWatchdogTickAt;
    lastWatchdogTickAt = now;
    if (tickDelayMs > WATCHDOG_STARVED_TICK_MS) {
      // Starved tick: the spec may be mid-work and merely unscheduled.
      touch();
      return;
    }
    if (liveClones.size === 0) return;
    if (inFlight > 0) return;
    if (Date.now() - lastActivityAt < IDLE_WINDOW_MS) return;
    if (!loopIsIdle()) return;
    const clones = [...liveClones];
    liveClones.clear();
    console.error(`freshPGlite: auto-closing ${clones.length} unclosed clone(s) at idle so the process can exit`);
    for (const clone of clones) {
      void clone.close().catch(() => undefined);
    }
  }, WATCHDOG_TICK_MS);
  watchdog.unref();
}

const TRACKED_METHODS = [
  'query',
  'exec',
  'sql',
  'describeQuery',
  'transaction',
  'runExclusive',
  'listen',
  'unlisten',
  'dumpDataDir',
] as const;

function trackActivity(pg: PGlite): void {
  const target = pg as unknown as Record<string, unknown>;
  for (const name of TRACKED_METHODS) {
    const original = target[name];
    if (typeof original !== 'function') continue;
    target[name] = function (this: unknown, ...args: unknown[]): unknown {
      inFlight += 1;
      touch();
      let result: unknown;
      try {
        result = (original as (...a: unknown[]) => unknown).apply(this, args);
      } catch (error) {
        inFlight -= 1;
        touch();
        throw error;
      }
      if (result instanceof Promise) {
        return result.finally(() => {
          inFlight -= 1;
          touch();
        });
      }
      inFlight -= 1;
      touch();
      return result;
    };
  }
}

export async function freshPGlite(options?: Omit<PGliteOptions, 'loadDataDir'>): Promise<PGlite> {
  const dump = await templateDump();
  const pg = new PGlite({ ...options, loadDataDir: dump });
  await pg.waitReady;
  liveClones.add(pg);
  trackActivity(pg);
  const originalClose = pg.close.bind(pg);
  let closed = false;
  pg.close = async () => {
    if (closed) return;
    closed = true;
    liveClones.delete(pg);
    touch();
    await originalClose();
    touch();
  };
  touch();
  startWatchdog();
  return pg;
}

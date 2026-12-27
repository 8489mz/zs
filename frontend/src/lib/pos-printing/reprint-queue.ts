/**
 * Printer-failure reprint queue (Desktop Pack, failure path only).
 * The healthy print path is untouched: only when a silent print does not
 * report success is the job queued here (cap 5, oldest dropped), so the
 * cashier can retry or dismiss it from the POS instead of a blocking dialog.
 */
export type PrintOutcome = 'printed' | 'failed' | 'unknown';

export interface ReprintJob {
  id: number;
  label: string;
  queuedAt: number;
  /** The document may already be on paper: check before printing again. */
  unknown: boolean;
  retry: () => Promise<PrintOutcome>;
}

export const REPRINT_QUEUE_CAP = 5;

// Replaced on every change so React can compare snapshots.
let queue: readonly ReprintJob[] = [];
let nextId = 1;
const running = new Set<number>();
const listeners = new Set<() => void>();

function publish(next: readonly ReprintJob[]): void {
  queue = next;
  listeners.forEach((listener) => listener());
}

export function subscribeReprintQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Returns the oldest job when it had to be dropped to make room. */
export function enqueueReprint(label: string, retry: () => Promise<PrintOutcome>, unknown = false): ReprintJob | null {
  const next = [...queue, { id: nextId++, label, queuedAt: Date.now(), unknown, retry }];
  const dropped = next.length > REPRINT_QUEUE_CAP ? (next.shift() ?? null) : null;
  publish(next);
  return dropped;
}

export function listReprintQueue(): readonly ReprintJob[] {
  return queue;
}

export function clearReprintQueue(): void {
  running.clear();
  publish([]);
}

export function dismissReprint(id: number): void {
  publish(queue.filter((job) => job.id !== id));
}

/** Retry one queued job; removes it once printed. */
export async function retryReprint(id: number): Promise<PrintOutcome | 'busy' | 'missing'> {
  const job = queue.find((entry) => entry.id === id);
  if (!job) return 'missing';
  if (running.has(id)) return 'busy';
  running.add(id);
  try {
    const outcome = await job.retry().catch((): PrintOutcome => 'failed');
    if (outcome === 'printed') dismissReprint(id);
    else publish(queue.map((entry) => (entry.id === id ? { ...entry, unknown: entry.unknown || outcome === 'unknown' } : entry)));
    return outcome;
  } finally {
    running.delete(id);
  }
}

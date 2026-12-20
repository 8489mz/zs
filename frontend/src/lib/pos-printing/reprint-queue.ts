/**
 * Printer-failure reprint queue (Desktop Pack, failure path only).
 * Carbon's healthy print path is untouched: only when a silent print reports
 * failure do we queue the job here (cap 5, oldest dropped) and toast instead
 * of opening a modal print dialog that blocks the cashier.
 */
export interface ReprintJob {
  id: number;
  label: string;
  queuedAt: number;
  retry: () => Promise<boolean>;
}

export const REPRINT_QUEUE_CAP = 5;

const queue: ReprintJob[] = [];
let nextId = 1;

export function enqueueReprint(label: string, retry: () => Promise<boolean>): ReprintJob {
  const job: ReprintJob = { id: nextId++, label, queuedAt: Date.now(), retry };
  queue.push(job);
  while (queue.length > REPRINT_QUEUE_CAP) queue.shift();
  return job;
}

export function listReprintQueue(): readonly ReprintJob[] {
  return queue;
}

export function clearReprintQueue(): void {
  queue.length = 0;
}

/** Retry the oldest queued job; removes it on success, keeps it on failure. */
export async function retryNextReprint(): Promise<boolean> {
  const job = queue[0];
  if (!job) return false;
  const ok = await job.retry().catch(() => false);
  if (ok) queue.shift();
  return ok;
}

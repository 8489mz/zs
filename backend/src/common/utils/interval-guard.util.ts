/**
 * INV-CORE6-INTERVAL-GUARD: background schedulers never overlap
 * themselves (a slow tick must not stack a second run on the same
 * tables), never keep the process alive on shutdown (unref), and
 * start with jitter so a fleet restart does not fire every job in
 * the same millisecond.
 */
export interface GuardedInterval {
  stop: () => void;
  readonly running: boolean;
}

export function startGuardedInterval(
  task: () => Promise<void> | void,
  intervalMs: number,
  options: { jitterMs?: number; onError?: (error: unknown) => void } = {},
): GuardedInterval {
  let running = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const tick = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      await task();
    } catch (error) {
      options.onError?.(error);
    } finally {
      running = false;
    }
  };

  const jitter = options.jitterMs ?? Math.min(5_000, Math.floor(intervalMs / 10));
  const firstDelay = intervalMs + Math.floor(Math.random() * Math.max(0, jitter));
  const start = (): void => {
    timer = setInterval(() => void tick(), intervalMs);
    timer.unref?.();
  };
  const starter = setTimeout(start, firstDelay);
  starter.unref?.();

  return {
    stop: () => {
      stopped = true;
      clearTimeout(starter);
      if (timer) clearInterval(timer);
    },
    get running() {
      return running;
    },
  };
}

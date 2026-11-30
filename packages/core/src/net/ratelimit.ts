/**
 * Per-host request spacing. Each host has a minimum interval between requests (from the
 * source's rateLimit, robots.txt Crawl-delay or the global default) and an optional backoff
 * set after HTTP 429/503 responses.
 */
export class RateLimiter {
  private next = new Map<string, number>();
  private intervals = new Map<string, number>();
  private chains = new Map<string, Promise<void>>();

  constructor(private defaultIntervalMs: number) {}

  setDefault(ms: number): void {
    this.defaultIntervalMs = ms;
  }

  /** Raise (never lower below what robots.txt asked) the interval for a host. */
  setInterval(host: string, ms: number): void {
    this.intervals.set(host, Math.max(ms, this.intervals.get(host) ?? 0));
  }

  intervalFor(host: string, override?: number): number {
    return Math.max(override ?? this.defaultIntervalMs, this.intervals.get(host) ?? 0);
  }

  backoff(host: string, ms: number): void {
    this.next.set(host, Math.max(this.next.get(host) ?? 0, Date.now() + ms));
  }

  /** Resolve when the caller may send a request to `host`. Requests queue in order. */
  acquire(host: string, intervalMs?: number, signal?: AbortSignal): Promise<void> {
    const prev = this.chains.get(host) ?? Promise.resolve();
    const run = prev.then(async () => {
      const wait = (this.next.get(host) ?? 0) - Date.now();
      if (wait > 0) await sleep(wait, signal);
      this.next.set(host, Date.now() + this.intervalFor(host, intervalMs));
    });
    const settled = run.catch(() => undefined);
    this.chains.set(host, settled);
    return run;
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

import { type AdditionalData } from './attempt-data.js';
import { type HealthIndicatorStatus } from './health-indicator-result.interface.js';

/**
 * What one run of an attempt function gave, before the settings of the
 * attempt (static data, `degraded`) are applied.
 *
 * @internal
 */
export type AttemptOutcome = {
  status: HealthIndicatorStatus.UP | HealthIndicatorStatus.DOWN;
  data: AdditionalData;
  responseTime: number;
};

type CacheEntry = {
  promise: Promise<AttemptOutcome>;
  expiresAt: number;
  settled: boolean;
};

/**
 * Caches the outcome of health check attempts by indicator key.
 * Concurrent calls for the same key share a single in-flight run.
 *
 * @internal
 */
export class AttemptCache {
  private readonly entries = new Map<string, CacheEntry>();

  /**
   * Returns the cached value while it is fresh, otherwise runs `run` and caches it.
   * `cached` is `true` only if the value was already settled, not for callers
   * that joined an in-flight run.
   *
   * @param force If `true`, bypasses a settled cache entry and starts a fresh
   *   run. Still joins an in-flight (unsettled) run so concurrent callers
   *   share a single downstream call.
   */
  async getOrRun(
    key: string,
    ttlMs: number,
    run: () => Promise<AttemptOutcome>,
    force = false,
  ): Promise<{ value: AttemptOutcome; cached: boolean }> {
    const existing = this.entries.get(key);

    if (!force && existing && existing.expiresAt > Date.now()) {
      const cached = existing.settled;
      return { value: await existing.promise, cached };
    }

    // If there is an in-flight (unsettled) run within its TTL, join it even
    // when force=true, so concurrent callers share a single downstream call.
    // A force refresh only skips a *settled* cache entry.
    if (existing && !existing.settled && existing.expiresAt > Date.now()) {
      return { value: await existing.promise, cached: false };
    }

    // Store the entry *before* calling run() so concurrent callers that
    // arrive between the two can find the in-flight entry and join it.
    const entry: CacheEntry = {
      promise: undefined!,
      expiresAt: Date.now() + ttlMs,
      settled: false,
    };
    this.entries.set(key, entry);

    let promise: Promise<AttemptOutcome>;
    try {
      promise = run();
    } catch (err) {
      this.entries.delete(key);
      throw err;
    }
    entry.promise = promise;

    const value = await entry.promise;
    // The TTL starts once the run has finished.
    entry.expiresAt = Date.now() + ttlMs;
    entry.settled = true;

    return { value, cached: false };
  }
}

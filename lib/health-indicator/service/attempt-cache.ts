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
 * When a combined health check has a deadline, late-arriving results (those
 * that settle after the deadline) are stored separately so the **next** round
 * can observe both the unique final state published for the previous round
 * and the late arrivals.
 *
 * @internal
 */
export class AttemptCache {
  private readonly entries = new Map<string, CacheEntry>();

  /**
   * Late results that arrived after a previous round's deadline.
   * Keyed by indicator key; consumed once by the next `getOrRun` call that
   * does not find a fresh cache entry.
   */
  private readonly lateOutcomes = new Map<string, AttemptOutcome[]>();

  /**
   * Returns the cached value while it is fresh, otherwise runs `run` and caches it.
   * `cached` is `true` only if the value was already settled, not for callers
   * that joined an in-flight run.
   */
  async getOrRun(
    key: string,
    ttlMs: number,
    run: () => Promise<AttemptOutcome>,
  ): Promise<{ value: AttemptOutcome; cached: boolean }> {
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > Date.now()) {
      const cached = existing.settled;
      return { value: await existing.promise, cached };
    }

    // Before starting a new run, check for late arrivals from a previous
    // round whose deadline cut off before this indicator settled.  Consume
    // them so they are observed exactly once by this round.
    const late = this.lateOutcomes.get(key);
    if (late && late.length > 0) {
      const merged = this.mergeLateOutcomes(late);
      this.lateOutcomes.delete(key);
      // Store the merged late result as a fresh cache entry so concurrent
      // callers share it and it stays cached for the TTL.
      const entry: CacheEntry = {
        promise: Promise.resolve(merged),
        expiresAt: Date.now() + ttlMs,
        settled: true,
      };
      this.entries.set(key, entry);
      return { value: merged, cached: true };
    }

    const entry: CacheEntry = {
      promise: run(),
      expiresAt: Date.now() + ttlMs,
      settled: false,
    };
    this.entries.set(key, entry);

    const value = await entry.promise;
    // The TTL starts once the run has finished.
    entry.expiresAt = Date.now() + ttlMs;
    entry.settled = true;

    return { value, cached: false };
  }

  /**
   * Stores a late outcome for the given key.  Late outcomes are results that
   * arrived after a combined health check's deadline had already fired.
   * They do **not** overwrite the published state of that round; instead they
   * are held until the next `getOrRun` call starts a fresh run.
   */
  addLateOutcome(key: string, outcome: AttemptOutcome): void {
    const existing = this.lateOutcomes.get(key);
    if (existing) {
      existing.push(outcome);
    } else {
      this.lateOutcomes.set(key, [outcome]);
    }
  }

  /**
   * Merge multiple late outcomes for the same key into a single outcome.
   * The last outcome wins for the status and data (same semantics as
   * `Object.assign` in `getSummary`).
   */
  private mergeLateOutcomes(outcomes: AttemptOutcome[]): AttemptOutcome {
    let merged: AttemptOutcome = outcomes[0];
    for (let i = 1; i < outcomes.length; i++) {
      merged = {
        status: outcomes[i].status,
        data: { ...merged.data, ...outcomes[i].data },
        responseTime: Math.max(merged.responseTime, outcomes[i].responseTime),
      };
    }
    return merged;
  }
}

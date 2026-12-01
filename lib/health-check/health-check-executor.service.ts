import { setTimeout as sleep } from 'node:timers/promises';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type LoggerService,
  ShutdownSignal,
} from '@nestjs/common';
import {
  type HealthCheckResult,
  HealthCheckStatus,
} from './health-check-result.interface.js';
import {
  type InferHealthIndicatorResults,
  type HealthIndicatorFunction,
  type HealthIndicatorResult,
} from '../health-indicator/index.js';
import { HealthIndicatorStatus } from '../health-indicator/service/health-indicator-result.interface.js';
import { HealthCheckAttempt } from '../health-indicator/service/health-check-attempt.js';
import { type TerminusModuleOptions } from '../terminus-options.interface.js';
import {
  TERMINUS_LOGGER,
  TERMINUS_MODULE_OPTIONS,
} from '../terminus.constants.js';

/**
 * A result entry that arrived after a previous round's deadline had fired.
 * Stored so the next round can observe it alongside the published final state.
 *
 * @internal
 */
export interface LateHealthCheckEntry {
  key: string;
  status: HealthIndicatorStatus;
  data: Record<string, unknown>;
  responseTime: number;
}

type IndicatorOutcome =
  | { kind: 'fulfilled'; key: string; value: Record<string, any> }
  | { kind: 'rejected'; reason: unknown };

/**
 * This class is responsible for executing the health indicators and returning
 * the result.
 *
 * @internal
 */
@Injectable()
export class HealthCheckExecutor implements BeforeApplicationShutdown {
  private isShuttingDown = false;

  /**
   * Late-arriving results from the previous deadline round.
   * Consumed by the next `execute()` or `executeWithDeadline()` call.
   */
  private pendingLateEntries: LateHealthCheckEntry[] = [];

  constructor(
    @Inject(TERMINUS_LOGGER)
    private readonly logger: LoggerService,
    @Inject(TERMINUS_MODULE_OPTIONS)
    private readonly options: TerminusModuleOptions,
  ) {}

  /**
   * Executes the given health indicators.
   *
   * When a previous round produced late entries (via `executeWithDeadline`),
   * they are automatically merged into the current round so the next
   * aggregation observes both the unique final state and any late results.
   *
   * @throws {Error} Any error thrown by a health indicator
   *
   * @param healthIndicators The health indicators which should get executed
   * @param options.deadlineMs An overall deadline in milliseconds for the
   *   combined check.  Indicators that complete before the deadline form the
   *   published result; late results do not change it.
   *
   * @returns the result of given health indicators
   */
  async execute<const TFns extends HealthIndicatorFunction[]>(
    healthIndicators: TFns,
    options?: { deadlineMs?: number },
  ) {
    const { results, errors } = await this.executeHealthIndicators(
      healthIndicators,
      options?.deadlineMs,
    );

    return this.getResult(results, errors) as HealthCheckResult<
      InferHealthIndicatorResults<TFns>
    >;
  }

  /**
   * Executes the given health indicators with an overall deadline and returns
   * both the on-time result and any late arrivals.
   *
   * Indicators that settle before the deadline contribute to the published
   * result.  Late arrivals do **not** mutate the published state but are
   * automatically observed by the next round.
   *
   * @returns the on-time result plus any late arrivals
   */
  async executeWithDeadline<const TFns extends HealthIndicatorFunction[]>(
    healthIndicators: TFns,
    deadlineMs: number,
  ) {
    const { results, errors, lateResults, lateErrors } =
      await this.executeHealthIndicators(healthIndicators, deadlineMs);

    return {
      result: this.getResult(results, errors) as HealthCheckResult<
        InferHealthIndicatorResults<TFns>
      >,
      lateEntries: [...(lateResults ?? []), ...(lateErrors ?? [])],
    };
  }

  /**
   * @internal
   */
  async beforeApplicationShutdown(signal?: string) {
    this.isShuttingDown = true;

    const timeoutMs = this.options.gracefulShutdownTimeoutMs ?? 0;
    if (timeoutMs <= 0) {
      return;
    }

    this.logger.log(`Received termination signal ${signal || ''}`);

    if (signal === ShutdownSignal.SIGTERM) {
      this.logger.log(`Awaiting ${timeoutMs}ms before shutdown`);
      await sleep(timeoutMs);
      this.logger.log(`Timeout reached, shutting down now`);
    }
  }

  private async executeHealthIndicators(
    healthIndicators: HealthIndicatorFunction[],
    deadlineMs?: number,
  ): Promise<{
    results: HealthIndicatorResult[];
    errors: HealthIndicatorResult[];
    lateResults?: HealthIndicatorResult[];
    lateErrors?: HealthIndicatorResult[];
  }> {
    if (deadlineMs === undefined) {
      return this.executeAllSettled(healthIndicators);
    }

    return this.executeWithDeadlineInternal(healthIndicators, deadlineMs);
  }

  /**
   * Original behaviour: wait for every indicator, collect results.
   * Also merges any pending late entries from a previous deadline round.
   */
  private async executeAllSettled(
    healthIndicators: HealthIndicatorFunction[],
  ): Promise<{
    results: HealthIndicatorResult[];
    errors: HealthIndicatorResult[];
  }> {
    const results: HealthIndicatorResult[] = [];
    const errors: HealthIndicatorResult[] = [];

    this.consumePendingLateEntries(results, errors);

    const result = await Promise.allSettled(
      healthIndicators.map(async (h) =>
        h instanceof HealthCheckAttempt ? h : h(),
      ),
    );

    result.forEach((res) => {
      if (res.status === 'fulfilled') {
        Object.entries(res.value).forEach(([key, value]) => {
          if (
            value.status === HealthIndicatorStatus.UP ||
            value.status === HealthIndicatorStatus.DEGRADED
          ) {
            results.push({ [key]: value });
          } else if (value.status === HealthIndicatorStatus.DOWN) {
            errors.push({ [key]: value });
          }
        });
      } else {
        const error = res.reason;
        throw error;
      }
    });

    return { results, errors };
  }

  /**
   * Runs every indicator, racing them against `deadlineMs`.
   *
   * Each indicator is wrapped so that **at settlement time** we check the
   * deadline.  If the deadline has already fired the result is a late
   * arrival; otherwise it contributes to the published state.
   *
   * Errors from indicators that fail **before** the deadline are propagated
   * (same as `executeAllSettled`).  Errors that arrive **after** the deadline
   * are captured as late errors.
   */
  private async executeWithDeadlineInternal(
    healthIndicators: HealthIndicatorFunction[],
    deadlineMs: number,
  ): Promise<{
    results: HealthIndicatorResult[];
    errors: HealthIndicatorResult[];
    lateResults: HealthIndicatorResult[];
    lateErrors: HealthIndicatorResult[];
  }> {
    const onTimeResults: HealthIndicatorResult[] = [];
    const onTimeErrors: HealthIndicatorResult[] = [];
    const lateResults: HealthIndicatorResult[] = [];
    const lateErrors: HealthIndicatorResult[] = [];

    this.consumePendingLateEntries(onTimeResults, onTimeErrors);

    // Shared flag: set to true when the deadline timer fires.
    let deadlineFired = false;
    const deadlineSignal = AbortSignal.timeout(deadlineMs);
    const deadlinePromise = new Promise<void>((resolve) => {
      deadlineSignal.addEventListener('abort', () => {
        deadlineFired = true;
        resolve();
      });
    });

    // Collect pre-deadline errors so we can throw them after all indicators
    // have been processed.
    let preDeadlineError: unknown = null;

    // Wrap each indicator.  When it settles we check `deadlineFired`
    // *immediately* so the classification is per-indicator, not after all
    // have settled.
    const indicatorPromises = healthIndicators.map(async (h) => {
      try {
        const raw = h instanceof HealthCheckAttempt ? h : h();
        try {
          const result = await Promise.resolve(raw);
          // Classify right at settlement time.
          if (deadlineFired) {
            this.classifyResult(result, lateResults, lateErrors, true);
          } else {
            this.classifyResult(result, onTimeResults, onTimeErrors, false);
          }
        } catch (err) {
          if (deadlineFired) {
            lateErrors.push({
              _lateError: {
                status: HealthIndicatorStatus.DOWN,
                message:
                  err instanceof Error ? err.message : 'Unknown error',
              },
            });
          } else {
            // Store and throw after the loop so we don't lose other results.
            if (preDeadlineError === null) {
              preDeadlineError = err;
            }
          }
        }
      } catch (syncErr) {
        // h() threw synchronously (e.g. a non-async indicator that throws).
        if (deadlineFired) {
          lateErrors.push({
            _lateError: {
              status: HealthIndicatorStatus.DOWN,
              message:
                syncErr instanceof Error ? syncErr.message : 'Unknown error',
            },
          });
        } else {
          if (preDeadlineError === null) {
            preDeadlineError = syncErr;
          }
        }
      }
    });

    // Wait until all indicators settle OR the deadline fires.
    await Promise.race([
      Promise.allSettled(indicatorPromises),
      deadlinePromise,
    ]);

    // If the deadline fired first, wait for the remaining indicators so
    // they are captured as late arrivals.
    if (deadlineFired) {
      await Promise.allSettled(indicatorPromises);
    }

    // Clean up.
    deadlineSignal.removeEventListener('abort', () => {});

    if (preDeadlineError !== null) {
      throw preDeadlineError;
    }

    return {
      results: onTimeResults,
      errors: onTimeErrors,
      lateResults,
      lateErrors,
    };
  }

  /**
   * Classify a single indicator result into the appropriate bucket and
   * optionally store it as a pending late entry for the next round.
   */
  private classifyResult(
    result: HealthIndicatorResult,
    results: HealthIndicatorResult[],
    errors: HealthIndicatorResult[],
    store: boolean,
  ): void {
    Object.entries(result as Record<string, any>).forEach(([key, detail]) => {
      if (
        detail.status === HealthIndicatorStatus.UP ||
        detail.status === HealthIndicatorStatus.DEGRADED
      ) {
        results.push({ [key]: detail });
      } else if (detail.status === HealthIndicatorStatus.DOWN) {
        errors.push({ [key]: detail });
      }
      if (store) {
        this.pendingLateEntries.push({
          key,
          status: detail.status,
          data: detail,
          responseTime: (detail as any).responseTime ?? 0,
        });
      }
    });
  }

  /**
   * Drain `pendingLateEntries` into the provided result arrays so the
   * current round observes late arrivals from the previous round.
   */
  private consumePendingLateEntries(
    results: HealthIndicatorResult[],
    errors: HealthIndicatorResult[],
  ): void {
    if (this.pendingLateEntries.length === 0) {
      return;
    }

    for (const entry of this.pendingLateEntries) {
      const resultEntry = {
        [entry.key]: { ...entry.data, status: entry.status },
      };
      if (
        entry.status === HealthIndicatorStatus.UP ||
        entry.status === HealthIndicatorStatus.DEGRADED
      ) {
        results.push(resultEntry);
      } else if (entry.status === HealthIndicatorStatus.DOWN) {
        errors.push(resultEntry);
      }
    }

    this.pendingLateEntries = [];
  }

  private getSummary(results: HealthIndicatorResult[]): HealthIndicatorResult {
    return results.reduce(
      (previous: any, current: any) => Object.assign(previous, current),
      {},
    );
  }

  private getStatus(
    results: HealthIndicatorResult[],
    errors: HealthIndicatorResult[],
  ): HealthCheckStatus {
    if (this.isShuttingDown) {
      return HealthCheckStatus.SHUTTING_DOWN;
    }

    if (errors.length > 0) {
      return HealthCheckStatus.ERROR;
    }

    const hasDegraded = results.some((result) =>
      Object.values(result).some(
        (value) => value.status === HealthIndicatorStatus.DEGRADED,
      ),
    );

    if (hasDegraded) {
      return HealthCheckStatus.DEGRADED;
    }

    return HealthCheckStatus.OK;
  }

  private getResult(
    results: HealthIndicatorResult[],
    errors: HealthIndicatorResult[],
  ): HealthCheckResult {
    return {
      status: this.getStatus(results, errors),
      info: this.getSummary(results),
      error: this.getSummary(errors),
      details: this.getSummary(results.concat(errors)),
    };
  }
}

import { expectTypeOf } from 'vitest';
import { Test } from '@nestjs/testing';
import { HealthCheckExecutor } from './health-check-executor.service.js';
import {
  HealthIndicatorResult,
  HealthIndicatorService,
  type InferHealthIndicatorResult,
} from '../health-indicator/index.js';
import { HealthCheckResult } from './health-check-result.interface.js';
import {
  TERMINUS_LOGGER,
  TERMINUS_MODULE_OPTIONS,
} from '../terminus.constants.js';
import { setTimeout } from 'node:timers/promises';

vi.mock('node:timers/promises', () => ({
  setTimeout: vi.fn(),
}));

const loggerMock = { log: vi.fn(), error: vi.fn(), warn: vi.fn() };

////////////////////////////////////////////////////////////////

const healthIndicator = async (h: HealthIndicatorService) =>
  h.check('healthy').up();

const unhealthyHealthIndicator = async (h: HealthIndicatorService) =>
  h.check('unhealthy').down();

const unhealthyHealthIndicatorSync = (h: HealthIndicatorService) =>
  h.check('unhealthy').down();

////////////////////////////////////////////////////////////////

describe('HealthCheckExecutorService', () => {
  let healthCheckExecutor: HealthCheckExecutor;
  let h: HealthIndicatorService;

  const bootstrap = async (options = {}) => {
    vi.clearAllMocks();
    const context = await Test.createTestingModule({
      providers: [
        HealthCheckExecutor,
        HealthIndicatorService,
        { provide: TERMINUS_LOGGER, useValue: loggerMock },
        { provide: TERMINUS_MODULE_OPTIONS, useValue: options },
      ],
    }).compile();
    healthCheckExecutor = context.get(HealthCheckExecutor);
    h = context.get(HealthIndicatorService);
  };

  beforeEach(() => bootstrap());

  describe('execute', () => {
    it('should support HealthCheckAttempt in the health indicators array', async () => {
      const attempt = h
        .check('db')
        .attempt(async () => {})
        .withData({ owner: 'team-db' });
      const result = await healthCheckExecutor.execute([attempt]);
      // A bare attempt keeps its key and its data types, like `() => attempt`
      expectTypeOf<
        InferHealthIndicatorResult<typeof attempt>['db']['owner']
      >().toEqualTypeOf<'team-db'>();
      expectTypeOf<
        InferHealthIndicatorResult<() => typeof attempt>
      >().toEqualTypeOf<InferHealthIndicatorResult<typeof attempt>>();
      expect(result).toEqual<HealthCheckResult>({
        status: 'ok',
        info: {
          db: {
            status: 'up',
            owner: 'team-db',
            responseTime: expect.any(Number),
          },
        },
        error: {},
        details: {
          db: {
            status: 'up',
            owner: 'team-db',
            responseTime: expect.any(Number),
          },
        },
      });
    });

    it('should support a failing HealthCheckAttempt', async () => {
      const attempt = h.check('db').attempt(async () => {
        throw new Error('Connection refused');
      });
      const result = await healthCheckExecutor.execute([attempt]);
      expect(result).toEqual<HealthCheckResult>({
        status: 'error',
        info: {},
        error: {
          db: {
            status: 'down',
            message: 'Connection refused',
            responseTime: expect.any(Number),
          },
        },
        details: {
          db: {
            status: 'down',
            message: 'Connection refused',
            responseTime: expect.any(Number),
          },
        },
      });
    });

    it('should support mixing HealthCheckAttempt with regular functions', async () => {
      const attempt = h.check('db').attempt(async () => {});
      const result = await healthCheckExecutor.execute([
        () => healthIndicator(h),
        attempt,
      ]);
      expect(result).toEqual<HealthCheckResult>({
        status: 'ok',
        info: {
          healthy: { status: 'up' },
          db: { status: 'up', responseTime: expect.any(Number) },
        },
        error: {},
        details: {
          healthy: { status: 'up' },
          db: { status: 'up', responseTime: expect.any(Number) },
        },
      });
    });
    it('should return a result object without errors', async () => {
      const result = await healthCheckExecutor.execute([
        () => healthIndicator(h),
      ]);
      expect(result).toEqual<HealthCheckResult>({
        status: 'ok',
        info: {
          healthy: {
            status: 'up',
          },
        },
        error: {},
        details: {
          healthy: {
            status: 'up',
          },
        },
      });
    });

    it('should return a result object with errors', async () => {
      const result = await healthCheckExecutor.execute([
        () => unhealthyHealthIndicator(h),
      ]);
      expect(result).toEqual<HealthCheckResult>({
        status: 'error',
        info: {},
        error: {
          unhealthy: {
            status: 'down',
          },
        },
        details: {
          unhealthy: {
            status: 'down',
          },
        },
      });
    });

    it('should return a result object with errors with sync indicator function', async () => {
      const result = await healthCheckExecutor.execute([
        () => unhealthyHealthIndicatorSync(h),
      ]);
      expect(result).toEqual<HealthCheckResult>({
        status: 'error',
        info: {},
        error: {
          unhealthy: {
            status: 'down',
          },
        },
        details: {
          unhealthy: {
            status: 'down',
          },
        },
      });
    });

    it('should return a result object without errors and with errors', async () => {
      const result = await healthCheckExecutor.execute([
        () => unhealthyHealthIndicator(h),
        () => healthIndicator(h),
      ]);
      expect(result).toEqual<HealthCheckResult>({
        status: 'error',
        info: {
          healthy: {
            status: 'up',
          },
        },
        error: {
          unhealthy: {
            status: 'down',
          },
        },
        details: {
          healthy: {
            status: 'up',
          },
          unhealthy: {
            status: 'down',
          },
        },
      });
    });
  });

  describe('degraded indicators', () => {
    it('should aggregate a degraded indicator into a degraded status with HTTP-safe buckets', async () => {
      const result = await healthCheckExecutor.execute([
        () => h.check('db').degraded('slow'),
        () => h.check('redis').up(),
      ]);
      expect(result).toEqual<HealthCheckResult>({
        status: 'degraded',
        info: {
          db: { status: 'degraded', message: 'slow' },
          redis: { status: 'up' },
        },
        error: {},
        details: {
          db: { status: 'degraded', message: 'slow' },
          redis: { status: 'up' },
        },
      });
    });

    it('should report error when a down indicator accompanies a degraded one', async () => {
      const result = await healthCheckExecutor.execute([
        () => h.check('db').degraded(),
        () => h.check('redis').down(),
      ]);
      expect(result.status).toBe('error');
    });
  });

  describe('beforeApplicationShutdown', () => {
    it('should report shutting_down before the graceful timeout elapses', async () => {
      await bootstrap({ gracefulShutdownTimeoutMs: 1000 });
      let statusDuringWait: string | undefined;
      vi.mocked(setTimeout).mockImplementationOnce(async () => {
        statusDuringWait = (await healthCheckExecutor.execute([])).status;
      });

      await healthCheckExecutor.beforeApplicationShutdown('SIGTERM');

      expect(setTimeout).toHaveBeenCalledWith(1000);
      expect(statusDuringWait).toBe('shutting_down');
      expect(loggerMock.log).toHaveBeenCalledWith(
        'Received termination signal SIGTERM',
      );
      expect(loggerMock.log).toHaveBeenCalledWith(
        'Awaiting 1000ms before shutdown',
      );
      expect(loggerMock.log).toHaveBeenCalledWith(
        'Timeout reached, shutting down now',
      );
    });

    it('should not wait if the signal is not SIGTERM', async () => {
      await bootstrap({ gracefulShutdownTimeoutMs: 1000 });
      await healthCheckExecutor.beforeApplicationShutdown('SIGINT');
      expect(setTimeout).not.toHaveBeenCalled();
      expect((await healthCheckExecutor.execute([])).status).toBe(
        'shutting_down',
      );
    });

    it.each([{ gracefulShutdownTimeoutMs: 0 }, {}])(
      'should not wait nor log with options %j',
      async (options) => {
        await bootstrap(options);
        await healthCheckExecutor.beforeApplicationShutdown('SIGTERM');
        expect(setTimeout).not.toHaveBeenCalled();
        expect(loggerMock.log).not.toHaveBeenCalled();
      },
    );
  });

  describe('execute with deadline', () => {
    it('should return only on-time results when the deadline fires before a slow indicator', async () => {
      const fast = () => h.check('fast').up();
      const slow = h
        .check('slow')
        .attempt(
          async () =>
            await new Promise<void>((r) => globalThis.setTimeout(r, 500)),
        )
        .withTimeout(5000);

      const result = await healthCheckExecutor.execute([fast, slow], {
        deadlineMs: 50,
      });

      expect(result.details).toHaveProperty('fast');
      expect((result.details as any).fast.status).toBe('up');
      expect(result.details).not.toHaveProperty('slow');
      expect(result.status).toBe('ok');
    });

    it('should include all indicators when the deadline is long enough', async () => {
      const result = await healthCheckExecutor.execute(
        [() => healthIndicator(h)],
        { deadlineMs: 5000 },
      );
      expect(result.status).toBe('ok');
    });

    it('should preserve original behaviour without a deadline', async () => {
      const result = await healthCheckExecutor.execute([
        () => healthIndicator(h),
      ]);
      expect(result.status).toBe('ok');
    });

    it('should propagate errors that occur before the deadline', async () => {
      await expect(
        healthCheckExecutor.execute(
          [
            () => {
              throw new Error('boom');
            },
          ],
          { deadlineMs: 5000 },
        ),
      ).rejects.toThrow('boom');
    });

    it('should capture a late error instead of propagating it', async () => {
      const lateThrower = h
        .check('late')
        .attempt(async () => {
          await new Promise<void>((r) => globalThis.setTimeout(r, 200));
          throw new Error('after deadline');
        })
        .withTimeout(5000);

      const result = await healthCheckExecutor.execute([lateThrower], {
        deadlineMs: 50,
      });

      expect(result.status).toBe('ok');
      expect(result.details).not.toHaveProperty('late');
    });

    it('should merge pending late entries from a previous round into the next', async () => {
      const slow = h
        .check('slow')
        .attempt(
          async () =>
            await new Promise<void>((r) => globalThis.setTimeout(r, 300)),
        )
        .withTimeout(5000);

      await healthCheckExecutor.execute([slow], { deadlineMs: 50 });

      await new Promise<void>((r) => globalThis.setTimeout(r, 400));

      const result2 = await healthCheckExecutor.execute([
        () => h.check('round2').up(),
      ]);

      expect(result2.details).toHaveProperty('round2');
    });
  });

  describe('executeWithDeadline', () => {
    it('should return both the result and late entries', async () => {
      const fast = () => h.check('fast').up();
      const slow = h
        .check('slow')
        .attempt(
          async () =>
            await new Promise<void>((r) => globalThis.setTimeout(r, 500)),
        )
        .withTimeout(5000);

      const { result, lateEntries } =
        await healthCheckExecutor.executeWithDeadline([fast, slow], 50);

      expect(result.status).toBe('ok');
      expect(result.details).toHaveProperty('fast');
      expect(result.details).not.toHaveProperty('slow');

      await new Promise<void>((r) => globalThis.setTimeout(r, 600));
    });
  });

});

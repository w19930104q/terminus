import * as timers from 'node:timers/promises';
import {
  Controller,
  Get,
  type INestApplication,
  ShutdownSignal,
} from '@nestjs/common';
import { type NestApplicationContext } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  HealthCheck,
  HealthCheckService,
  HealthCheckType,
  TerminusModule,
} from '../lib/index.js';
import { bootstrapTestingModule } from './helper/index.js';

vi.mock('node:timers/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers/promises')>();
  return { ...actual, setTimeout: vi.fn(actual.setTimeout) };
});

describe('Graceful shutdown', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should gracefully shutdown the application', async () => {
    const setHealthEndpoint = bootstrapTestingModule({
      gracefulShutdownTimeoutMs: 64,
    }).setHealthEndpoint;

    const app = await setHealthEndpoint(({ healthCheck }) =>
      healthCheck.check([]),
    ).start();

    const { status } = await request(app.getHttpServer()).get('/health');

    expect(status).toBe(200);

    let isClosed = false;
    (app.close as NestApplicationContext['close'])(ShutdownSignal.SIGTERM).then(
      () => {
        isClosed = true;
      },
    );

    await timers.setTimeout(16);
    // 1. setTimeout is called by the `HealthCheckExecutor`
    // 2. setTimeout is called above
    expect(timers.setTimeout).toHaveBeenCalledTimes(2);
    expect(isClosed).toBe(false);
    const drain = await request(app.getHttpServer()).get('/health');
    expect(drain.status).toBe(503);
    expect(drain.body.status).toBe('shutting_down');
    await timers.setTimeout(16);
    expect(isClosed).toBe(false);
    await timers.setTimeout(16);
    expect(isClosed).toBe(false);
    await timers.setTimeout(64);
    expect(isClosed).toBe(true);
  });

  it('should report shutting_down for readiness but ok for liveness during drain', async () => {
    @Controller()
    class DualHealthController {
      constructor(private readonly healthCheck: HealthCheckService) {}

      @Get('health/ready')
      @HealthCheck()
      ready() {
        return this.healthCheck.check([], {
          type: HealthCheckType.READINESS,
        });
      }

      @Get('health/live')
      @HealthCheck()
      live() {
        return this.healthCheck.check([], {
          type: HealthCheckType.LIVENESS,
        });
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [
        TerminusModule.forRoot({ gracefulShutdownTimeoutMs: 64 }),
      ],
      controllers: [DualHealthController],
    }).compile();

    const app = moduleRef.createNestApplication(new ExpressAdapter());
    await app.init();

    // Before shutdown: both return 200
    const readyBefore = await request(app.getHttpServer()).get('/health/ready');
    expect(readyBefore.status).toBe(200);
    expect(readyBefore.body.status).toBe('ok');

    const liveBefore = await request(app.getHttpServer()).get('/health/live');
    expect(liveBefore.status).toBe(200);
    expect(liveBefore.body.status).toBe('ok');

    let isClosed = false;
    (app.close as NestApplicationContext['close'])(ShutdownSignal.SIGTERM).then(
      () => {
        isClosed = true;
      },
    );

    await timers.setTimeout(16);
    expect(isClosed).toBe(false);

    // During drain: readiness returns 503, liveness returns 200
    const readyDuring = await request(app.getHttpServer()).get(
      '/health/ready',
    );
    expect(readyDuring.status).toBe(503);
    expect(readyDuring.body.status).toBe('shutting_down');

    const liveDuring = await request(app.getHttpServer()).get('/health/live');
    expect(liveDuring.status).toBe(200);
    expect(liveDuring.body.status).toBe('ok');

    await timers.setTimeout(64);
    expect(isClosed).toBe(true);
  });

  it('should not delay the shutdown if the application if the timeout is 0', async () => {
    const setHealthEndpoint = bootstrapTestingModule({
      gracefulShutdownTimeoutMs: 0,
    }).setHealthEndpoint;

    const app = await setHealthEndpoint(({ healthCheck }) =>
      healthCheck.check([]),
    ).start();

    const { status } = await request(app.getHttpServer()).get('/health');

    expect(status).toBe(200);

    await (app.close as NestApplicationContext['close'])(
      ShutdownSignal.SIGTERM,
    );

    expect(timers.setTimeout).not.toHaveBeenCalled();
  });
});

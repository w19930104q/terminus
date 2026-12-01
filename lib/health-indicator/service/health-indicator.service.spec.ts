import { Injectable, Logger, type LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HealthIndicatorService } from './health-indicator.service.js';
import { TERMINUS_LOGGER } from '../../terminus.constants.js';
import { TerminusModule } from '../../terminus.module.js';

@Injectable()
class CustomLogger implements LoggerService {
  log = vi.fn();
  error = vi.fn();
  warn = vi.fn();
}

describe('HealthIndicatorService', () => {
  // Warnings are logged once per indicator key for the whole process, so each
  // test uses its own key: the test name.
  const key = () => expect.getState().currentTestName!;

  // The returned value of `attempt()` is deprecated and logs a warning
  const warnOnce = (service: HealthIndicatorService) =>
    service.check(key()).attempt(() => ({ ok: 1 }));

  let nestWarn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    nestWarn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should log the warnings with the Nest logger by default', async () => {
    const module = await Test.createTestingModule({
      imports: [TerminusModule.forRoot()],
    }).compile();

    await warnOnce(module.get(HealthIndicatorService));

    expect(nestWarn).toHaveBeenCalledWith(
      expect.stringContaining(`"${key()}"`),
      'HealthIndicatorService',
    );
  });

  it('should log no warning with logger: false', async () => {
    const module = await Test.createTestingModule({
      imports: [TerminusModule.forRoot({ logger: false })],
    }).compile();

    await warnOnce(module.get(HealthIndicatorService));

    expect(nestWarn).not.toHaveBeenCalled();
  });

  it('should log the warnings with a custom logger', async () => {
    const module = await Test.createTestingModule({
      imports: [TerminusModule.forRoot({ logger: CustomLogger })],
    }).compile();

    await warnOnce(module.get(HealthIndicatorService));

    expect(nestWarn).not.toHaveBeenCalled();
    expect(module.get<CustomLogger>(TERMINUS_LOGGER).warn).toHaveBeenCalledWith(
      expect.stringContaining(`"${key()}"`),
      'HealthIndicatorService',
    );
  });

  it('should log the warnings with a custom logger from forRootAsync', async () => {
    const logger = new CustomLogger();
    const module = await Test.createTestingModule({
      imports: [
        TerminusModule.forRootAsync({ useFactory: () => ({ logger }) }),
      ],
    }).compile();

    await warnOnce(module.get(HealthIndicatorService));

    expect(nestWarn).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`"${key()}"`),
      'HealthIndicatorService',
    );
  });

  it('should log no warning with logger: false from forRootAsync', async () => {
    const module = await Test.createTestingModule({
      imports: [
        TerminusModule.forRootAsync({ useFactory: () => ({ logger: false }) }),
      ],
    }).compile();

    await warnOnce(module.get(HealthIndicatorService));

    expect(nestWarn).not.toHaveBeenCalled();
  });

  describe('cache namespace isolation', () => {
    const dbFnA = vi.fn(async () => ({ instance: 'A' }));
    const dbFnB = vi.fn(async () => ({ instance: 'B' }));

    it('should not share cached results between separate DI containers', async () => {
      const moduleA = await Test.createTestingModule({
        imports: [TerminusModule.forRoot()],
      }).compile();
      const moduleB = await Test.createTestingModule({
        imports: [TerminusModule.forRoot()],
      }).compile();

      const serviceA = moduleA.get(HealthIndicatorService);
      const serviceB = moduleB.get(HealthIndicatorService);

      const resultA = await serviceA
        .check('db')
        .attempt(dbFnA)
        .cacheFor(1000);
      const resultB = await serviceB
        .check('db')
        .attempt(dbFnB)
        .cacheFor(1000);

      expect(dbFnA).toHaveBeenCalledTimes(1);
      expect(dbFnB).toHaveBeenCalledTimes(1);
      expect(resultA.db).toMatchObject({ status: 'up', instance: 'A' });
      expect(resultB.db).toMatchObject({ status: 'up', instance: 'B' });
    });

    it('should not share cached results between instances with different configured namespaces', async () => {
      const module = await Test.createTestingModule({
        imports: [TerminusModule.forRoot({ cacheNamespace: 'shared' })],
      }).compile();
      const sharedService = module.get(HealthIndicatorService);

      for (const ns of ['instance-a', 'instance-b']) {
        const nsModule = await Test.createTestingModule({
          imports: [TerminusModule.forRoot({ cacheNamespace: ns })],
        }).compile();
        const nsService = nsModule.get(HealthIndicatorService);

        await nsService.check('db').attempt(dbFnA).cacheFor(5000);
      }

      const sharedResult = await sharedService
        .check('db')
        .attempt(dbFnB)
        .cacheFor(5000);
      expect(sharedResult.db.cachedResponse).toBeUndefined();
      expect(dbFnA).toHaveBeenCalledTimes(2);
      expect(dbFnB).toHaveBeenCalledTimes(1);
    });

    it('should share cached results within the same namespace for consecutive requests', async () => {
      const module = await Test.createTestingModule({
        imports: [TerminusModule.forRoot({ cacheNamespace: 'stable' })],
      }).compile();
      const service = module.get(HealthIndicatorService);

      const fn = vi.fn(async () => ({}));
      await service.check('db').attempt(fn).cacheFor(5000);
      const cached = await service.check('db').attempt(fn).cacheFor(5000);

      expect(fn).toHaveBeenCalledTimes(1);
      expect(cached.db.cachedResponse).toBe(true);
    });
  });
});

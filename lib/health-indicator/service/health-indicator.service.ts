import {
  Inject,
  Injectable,
  type LoggerService,
  Optional,
} from '@nestjs/common';
import {
  TERMINUS_LOGGER,
  TERMINUS_MODULE_OPTIONS,
} from '../../terminus.constants.js';
import { type TerminusModuleOptions } from '../../terminus-options.interface.js';
import { AttemptCache } from './attempt-cache.js';
import { HealthIndicatorSession } from './health-indicator-session.js';

/**
 * Helper service which can be used to create health indicator results
 * @publicApi
 */
@Injectable()
export class HealthIndicatorService {
  private readonly cacheNamespace: string;
  private readonly cache = new AttemptCache();

  /**
   * @param logger The Terminus logger, for the warnings of the attempts
   */
  constructor(
    @Optional()
    @Inject(TERMINUS_LOGGER)
    private readonly logger?: LoggerService,
    @Optional()
    @Inject(TERMINUS_MODULE_OPTIONS)
    private readonly options?: TerminusModuleOptions,
  ) {
    this.cacheNamespace =
      options?.cacheNamespace ??
      Math.random().toString(36).slice(2, 10);
  }

  check<const TKey extends string>(key: TKey) {
    return new HealthIndicatorSession(
      key,
      this.cache,
      this.logger,
      this.cacheNamespace,
    );
  }
}

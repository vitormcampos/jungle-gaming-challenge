import { EntityManager } from '@mikro-orm/postgresql';
import { Inject, Injectable } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';

@Injectable()
export class PostgresHealthIndicator {
  constructor(
    @Inject(EntityManager) private readonly em: EntityManager,
    @Inject(HealthIndicatorService)
    private readonly indicators: HealthIndicatorService,
  ) {}

  check() {
    return this.indicators
      .check('postgres')
      .attempt(async ({ signal }) => {
        await this.em
          .fork({ signal, inflightQueryAbortStrategy: 'cancel query' })
          .execute('SELECT 1');
      })
      .withSuccessData(() => ({}))
      .withFailureData(() => ({ message: 'PostgreSQL unavailable' }))
      .withTimeout('1s');
  }
}

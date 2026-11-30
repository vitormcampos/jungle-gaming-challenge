import { Inject, Injectable } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';
import { WagerQueues } from '../wagering/infrastructure/sqs/wager-queues.js';

@Injectable()
export class SqsHealthIndicator {
  constructor(
    @Inject(WagerQueues) private readonly queues: WagerQueues,
    @Inject(HealthIndicatorService)
    private readonly indicators: HealthIndicatorService,
  ) {}

  check() {
    return this.indicators
      .check('sqs')
      .attempt(({ signal }) => this.queues.checkAvailability(signal))
      .withSuccessData(() => ({}))
      .withFailureData(() => ({ message: 'SQS unavailable' }))
      .withTimeout('1s');
  }
}

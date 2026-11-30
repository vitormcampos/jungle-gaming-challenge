import { Controller, Get, Inject } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
} from '@nestjs/terminus';
import { PostgresHealthIndicator } from './postgres-health.indicator.js';
import { SqsHealthIndicator } from './sqs-health.indicator.js';

@Controller('health')
export class HealthController {
  constructor(
    @Inject(HealthCheckService)
    private readonly health: HealthCheckService,
    @Inject(PostgresHealthIndicator)
    private readonly postgres: PostgresHealthIndicator,
    @Inject(SqsHealthIndicator)
    private readonly sqs: SqsHealthIndicator,
  ) {}

  @Get('live')
  @HealthCheck()
  live() {
    return this.health.check([]);
  }

  @Get('ready')
  @HealthCheck()
  ready() {
    return this.health.check([() => this.postgres.check(), () => this.sqs.check()]);
  }
}

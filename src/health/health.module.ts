import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { WageringModule } from '../wagering/wagering.module.js';
import { HealthController } from './health.controller.js';
import { PostgresHealthIndicator } from './postgres-health.indicator.js';
import { SqsHealthIndicator } from './sqs-health.indicator.js';

@Module({
  imports: [TerminusModule, WageringModule],
  controllers: [HealthController],
  providers: [PostgresHealthIndicator, SqsHealthIndicator],
})
export class HealthModule {}

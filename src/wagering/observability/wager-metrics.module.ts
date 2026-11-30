import { Module } from '@nestjs/common';
import { WagerQueuesModule } from '../infrastructure/sqs/wager-queues.module.js';
import { WagerMetrics } from './wager-metrics.service.js';
import { MetricsController } from './metrics.controller.js';

@Module({
  imports: [WagerQueuesModule],
  controllers: [MetricsController],
  providers: [WagerMetrics],
  exports: [WagerMetrics],
})
export class WagerMetricsModule {}

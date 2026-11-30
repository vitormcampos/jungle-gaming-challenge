import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import { WagerMetrics } from './wager-metrics.service.js';

@Controller('metrics')
export class MetricsController {
  constructor(@Inject(WagerMetrics) private readonly metrics: WagerMetrics) {}

  @Get()
  async scrape(@Res() response: Response): Promise<void> {
    const result = await this.metrics.scrape();
    response
      .set('Content-Type', result.contentType)
      .set('Cache-Control', 'no-store')
      .status(200)
      .send(result.body);
  }
}

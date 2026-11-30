import { SchedulerRegistry } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import type { AppEnvironment } from '../../config/environment.js';
import { validateEnvironment } from '../../config/environment.js';
import type { ProcessWagerTransaction } from '../application/process-wager-transaction.js';
import type { PendingReferenceClaimRepository } from '../infrastructure/persistence/pending-reference-claim.repository.js';
import { PendingReferenceRecoveryService } from './pending-reference-recovery.service.js';

describe('PendingReferenceRecoveryService scheduling', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('runs immediately, skips overlapping ticks, and drains on shutdown', async () => {
    let finishCurrentRun!: (claimed: number) => void;
    const processDue = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          finishCurrentRun = resolve;
        }),
    );
    const schedulerRegistry = new SchedulerRegistry();
    const service = new PendingReferenceRecoveryService(
      {} as PendingReferenceClaimRepository,
      {} as ProcessWagerTransaction,
      new ConfigService<AppEnvironment, true>(
        validateEnvironment({
          NODE_ENV: 'test',
          DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
        }),
      ),
      schedulerRegistry,
    );
    vi.spyOn(service, 'processDue').mockImplementation(processDue);

    service.onApplicationBootstrap();
    expect(processDue).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(processDue).toHaveBeenCalledTimes(1);

    let shutdownComplete = false;
    const shutdown = service.beforeApplicationShutdown().then(() => {
      shutdownComplete = true;
    });
    expect(schedulerRegistry.getIntervals()).toEqual([]);
    expect(shutdownComplete).toBe(false);

    finishCurrentRun(0);
    await shutdown;
    expect(shutdownComplete).toBe(true);
  });
});

import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import type { AppEnvironment } from '../../config/environment.js';
import { ProcessWagerTransaction } from '../application/process-wager-transaction.js';
import { WagerMetrics } from '../observability/wager-metrics.service.js';
import {
  PendingReferenceClaimRepository,
  type PendingReferenceClaim,
} from '../infrastructure/persistence/pending-reference-claim.repository.js';

const REFERENCE_RECOVERY_INTERVAL = 'pending-reference-recovery';

@Injectable()
export class PendingReferenceRecoveryService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(PendingReferenceRecoveryService.name);
  private running?: Promise<void>;

  constructor(
    @Inject(PendingReferenceClaimRepository)
    private readonly claims: PendingReferenceClaimRepository,
    @Inject(ProcessWagerTransaction)
    private readonly process: ProcessWagerTransaction,
    @Inject(ConfigService)
    private readonly config: ConfigService<AppEnvironment, true>,
    @Inject(SchedulerRegistry)
    private readonly schedulerRegistry: SchedulerRegistry,
    @Optional() @Inject(WagerMetrics) private readonly metrics?: WagerMetrics,
  ) {}

  onApplicationBootstrap(): void {
    void this.runSafely();
    const interval = setInterval(
      () => void this.runSafely(),
      this.config.getOrThrow('referenceWorkerIntervalMs'),
    );
    this.schedulerRegistry.addInterval(REFERENCE_RECOVERY_INTERVAL, interval);
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.schedulerRegistry.deleteInterval(REFERENCE_RECOVERY_INTERVAL);
    await this.running;
  }

  async processDue(now = new Date()): Promise<number> {
    const claimed = await this.claims.claimDue(
      now,
      this.config.getOrThrow('referenceWorkerBatchSize'),
    );

    if (claimed.length > 0) {
      this.logger.debug('pending_reference_batch_claimed', {
        event: 'pending_reference_batch_claimed',
        claimed: claimed.length,
      });
    }

    await Promise.all(claimed.map((claim) => this.recover(claim, now)));

    return claimed.length;
  }

  private async recover(
    claim: PendingReferenceClaim,
    now: Date,
  ): Promise<void> {
    const pendingAgeMs = Math.max(0, now.getTime() - claim.createdAt.getTime());
    try {
      const outcome = await this.process.processPendingReference(
        claim.transactionId,
        claim.leaseToken,
        now,
      );
      this.logger.log('pending_reference_recovery', {
        event: 'pending_reference_recovery',
        transactionId: claim.transactionId,
        walletId: claim.walletId,
        providerId: claim.providerId,
        attempt: claim.attempts + 1,
        pendingAgeMs,
        outcome,
      });
    } catch (error) {
      this.metrics?.recordRetry('pending_reference');
      // Let the lease expire so a transient failure can be retried later.
      this.logger.warn('pending_reference_retryable_failure', {
        event: 'pending_reference_retryable_failure',
        transactionId: claim.transactionId,
        walletId: claim.walletId,
        providerId: claim.providerId,
        attempt: claim.attempts + 1,
        pendingAgeMs,
        errorType: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  private async runSafely(): Promise<void> {
    if (this.running) return this.running;

    const running = this.processSafely();
    this.running = running;
    try {
      await running;
    } finally {
      if (this.running === running) this.running = undefined;
    }
  }

  private async processSafely(): Promise<void> {
    try {
      await this.processDue();
    } catch (error) {
      // Keep future scheduled ticks active; failed claims remain recoverable in PostgreSQL.
      this.logger.error('pending_reference_worker_failed', {
        event: 'pending_reference_worker_failed',
        errorType: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
}

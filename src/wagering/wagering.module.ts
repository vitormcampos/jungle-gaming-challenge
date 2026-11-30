import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { CreateWallet } from './application/create-wallet.js';
import { ProcessWagerTransaction } from './application/process-wager-transaction.js';
import { WageringQueries } from './application/wagering-queries.js';
import { PendingReferenceClaimRepository } from './infrastructure/persistence/pending-reference-claim.repository.js';
import { PendingReferenceRecoveryService } from './tasks/pending-reference-recovery.service.js';
import { OutboxRelay } from './infrastructure/sqs/outbox-relay.js';
import { WagerConsumer } from './infrastructure/sqs/wager-consumer.js';
import { WagerQueues } from './infrastructure/sqs/wager-queues.js';
import { WageringHttpFilter } from './presentation/http/wagering-http.filter.js';
import { WageringController } from './presentation/http/wagering.controller.js';
import { ProviderAuthGuard } from './presentation/http/provider-auth.guard.js';
import { MetricsController } from './observability/metrics.controller.js';
import { WagerMetrics } from './observability/wager-metrics.service.js';

@Module({
  controllers: [WageringController, MetricsController],
  providers: [
    CreateWallet,
    ProcessWagerTransaction,
    WageringQueries,
    ProviderAuthGuard,
    WagerQueues,
    WagerConsumer,
    OutboxRelay,
    PendingReferenceClaimRepository,
    PendingReferenceRecoveryService,
    WagerMetrics,
    { provide: APP_FILTER, useClass: WageringHttpFilter },
  ],
  exports: [CreateWallet, ProcessWagerTransaction, WagerQueues, WagerMetrics],
})
export class WageringModule {}

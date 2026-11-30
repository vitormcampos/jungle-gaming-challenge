import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { CreateWallet } from './application/create-wallet.js';
import { ProcessWagerTransaction } from './application/process-wager-transaction.js';
import { WageringQueries } from './application/wagering-queries.js';
import { RecoverPendingReference } from './application/recover-pending-reference.js';
import { WageringPersistence } from './application/ports/wagering-persistence.js';
import { WageringRead } from './application/ports/wagering-read.js';
import { PendingReferenceClaims } from './application/ports/pending-reference-claims.js';
import { MikroWageringPersistence } from './infrastructure/persistence/mikro-wagering-persistence.js';
import { MikroWageringRead } from './infrastructure/persistence/wagering-read.repository.js';
import { PendingReferenceClaimRepository } from './infrastructure/persistence/pending-reference-claim.repository.js';
import { WagerQueuesModule } from './infrastructure/sqs/wager-queues.module.js';
import { WagerMetricsModule } from './observability/wager-metrics.module.js';
import { PendingReferenceRecoveryService } from './tasks/pending-reference-recovery.service.js';
import { OutboxRelay } from './infrastructure/sqs/outbox-relay.js';
import { WagerConsumer } from './infrastructure/sqs/wager-consumer.js';
import { WageringHttpFilter } from './presentation/http/wagering-http.filter.js';
import { WageringController } from './presentation/http/wagering.controller.js';

@Module({
  imports: [WagerQueuesModule, WagerMetricsModule],
  controllers: [WageringController],
  providers: [
    { provide: WageringPersistence, useClass: MikroWageringPersistence },
    { provide: WageringRead, useClass: MikroWageringRead },
    {
      provide: PendingReferenceClaims,
      useClass: PendingReferenceClaimRepository,
    },
    CreateWallet,
    ProcessWagerTransaction,
    WageringQueries,
    RecoverPendingReference,
    WagerConsumer,
    OutboxRelay,
    PendingReferenceRecoveryService,
    { provide: APP_FILTER, useClass: WageringHttpFilter },
  ],
  exports: [WagerQueuesModule],
})
export class WageringModule {}

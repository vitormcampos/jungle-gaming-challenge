import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { CreateWallet } from './application/create-wallet.js';
import { ProcessWagerTransaction } from './application/process-wager-transaction.js';
import { WageringQueries } from './application/wagering-queries.js';
import { OutboxRelay } from './infrastructure/sqs/outbox-relay.js';
import { WagerConsumer } from './infrastructure/sqs/wager-consumer.js';
import { WagerQueues } from './infrastructure/sqs/wager-queues.js';
import { WageringHttpFilter } from './presentation/http/wagering-http.filter.js';
import { WageringController } from './presentation/http/wagering.controller.js';

@Module({
  controllers: [WageringController],
  providers: [
    CreateWallet,
    ProcessWagerTransaction,
    WageringQueries,
    WagerQueues,
    WagerConsumer,
    OutboxRelay,
    { provide: APP_FILTER, useClass: WageringHttpFilter },
  ],
  exports: [CreateWallet, ProcessWagerTransaction],
})
export class WageringModule {}

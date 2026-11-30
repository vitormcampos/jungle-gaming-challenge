import { Module } from '@nestjs/common';
import { WagerQueues } from './wager-queues.js';

@Module({ providers: [WagerQueues], exports: [WagerQueues] })
export class WagerQueuesModule {}

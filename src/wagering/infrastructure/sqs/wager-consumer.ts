import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  type Message,
} from '@aws-sdk/client-sqs';
import {
  Inject,
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import { ProcessWagerTransaction } from '../../application/process-wager-transaction.js';
import { WageringError } from '../../application/wagering-error.js';
import { PersistenceError } from '../../application/persistence-error.js';
import { DomainError } from '../../domain/domain-error.js';
import { invalidInput } from '../../presentation/wager-input.js';
import { wagerRequestInput } from '../../presentation/wager-request-input.js';
import {
  MAX_RECEIVES,
  VISIBILITY_SECONDS,
  WagerQueues,
} from './wager-queues.js';
import { WagerMetrics } from '../../observability/wager-metrics.service.js';

@Injectable()
export class WagerConsumer
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(WagerConsumer.name);
  private readonly stop = new AbortController();
  private polling?: Promise<unknown>;

  constructor(
    @Inject(WagerQueues) private readonly queues: WagerQueues,
    @Inject(ProcessWagerTransaction)
    private readonly process: ProcessWagerTransaction,
    @Inject(WagerMetrics) private readonly metrics: WagerMetrics,
  ) {}

  onApplicationBootstrap(): void {
    this.polling = Promise.all([this.poll(), this.poll()]);
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await this.polling;
  }

  private async poll(): Promise<void> {
    while (!this.stop.signal.aborted) {
      try {
        await this.receiveOnce(20, this.stop.signal);
      } catch (error) {
        if (this.stop.signal.aborted) return;

        this.metrics.recordRetry('sqs_consumer');
        this.logger.warn('sqs_poll_failed', {
          event: 'sqs_poll_failed',
          errorType: error instanceof Error ? error.name : 'unknown',
        });

        await delay(1000, undefined, { signal: this.stop.signal }).catch(
          () => undefined,
        );
      }
    }
  }

  async receiveOnce(waitSeconds = 0, signal?: AbortSignal): Promise<void> {
    const url = await this.queues.commandUrl();
    if (signal?.aborted) return;

    const timeout = AbortSignal.timeout((waitSeconds + 5) * 1000);
    const { Messages } = await this.queues.client.send(
      new ReceiveMessageCommand({
        QueueUrl: url,
        WaitTimeSeconds: waitSeconds,
        VisibilityTimeout: VISIBILITY_SECONDS,
        MaxNumberOfMessages: 1,
        MessageSystemAttributeNames: ['ApproximateReceiveCount'],
      }),
      { abortSignal: signal ? AbortSignal.any([timeout, signal]) : timeout },
    );

    for (const message of Messages ?? []) await this.handle(url, message);
  }

  private async handle(queueUrl: string, message: Message): Promise<void> {
    const receipt = message.ReceiptHandle;
    if (!receipt) throw new Error('SQS message has no receipt handle');

    const attempt = Number(message.Attributes?.ApproximateReceiveCount) || 1;
    let context: {
      messageId?: string;
      walletId?: string;
      providerId?: string;
      correlationId?: string;
    } = {};

    try {
      let payload: unknown;
      try {
        payload = JSON.parse(message.Body ?? '');
      } catch {
        invalidInput();
      }

      const { messageId, correlationId, command } = wagerRequestInput(payload);
      context = {
        messageId,
        correlationId,
        walletId: command.walletId,
        providerId: command.providerId,
      };

      const result = await this.process.execute(
        { ...command, correlationId, causationId: messageId },
        messageId,
      );

      this.logger.log('sqs_command_committed', {
        event: 'sqs_command_committed',
        ...context,
        transactionId: result?.transactionId,
        status: result?.status,
        duplicate: !result || result.idempotentReplay,
      });
    } catch (error) {
      this.metrics.recordRetry('sqs_consumer');
      const permanent =
        (error instanceof PersistenceError && error.permanent) ||
        error instanceof WageringError ||
        (error instanceof DomainError &&
          error.failureCode !== 'INVALID_TRANSACTION_STATE');
      this.logger.warn(
        attempt >= MAX_RECEIVES ? 'sqs_receive_limit' : 'sqs_command_retry',
        {
          event:
            attempt >= MAX_RECEIVES ? 'sqs_receive_limit' : 'sqs_command_retry',
          ...context,
          brokerMessageId: message.MessageId,
          attempt,
          permanent,
          failureClass: permanent
            ? 'permanent'
            : error instanceof PersistenceError && error.transient
              ? 'transient'
              : 'internal',
          failureCode:
            error instanceof WageringError || error instanceof DomainError
              ? error.failureCode
              : undefined,
        },
      );

      await this.queues.client.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: queueUrl,
          ReceiptHandle: receipt,
          VisibilityTimeout: permanent
            ? 0
            : Math.min(60, 2 ** Math.min(attempt, 6)),
        }),
        { abortSignal: AbortSignal.timeout(5000) },
      );
      return;
    }

    await this.queues.client.send(
      new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receipt }),
      { abortSignal: AbortSignal.timeout(5000) },
    );
  }
}

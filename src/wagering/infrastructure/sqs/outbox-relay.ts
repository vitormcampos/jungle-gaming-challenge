import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { EntityManager } from '@mikro-orm/postgresql';
import {
  Inject,
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { IntegrationEventEnvelope } from '../../domain/events/integration-event.types.js';
import { WagerQueues } from './wager-queues.js';
import { WagerMetrics } from '../../observability/wager-metrics.service.js';

@Injectable()
export class OutboxRelay
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(OutboxRelay.name);
  private readonly stop = new AbortController();
  private running?: Promise<void>;

  constructor(
    @Inject(EntityManager) private readonly em: EntityManager,
    @Inject(WagerQueues) private readonly queues: WagerQueues,
    @Inject(WagerMetrics) private readonly metrics: WagerMetrics,
  ) {}

  onApplicationBootstrap(): void {
    this.running = this.run();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await this.running;
  }

  private async run(): Promise<void> {
    while (!this.stop.signal.aborted) {
      try {
        if (await this.publishOnce()) continue;
      } catch (error) {
        this.metrics.recordRetry('outbox_relay');
        this.logger.error('outbox_relay_failed', {
          event: 'outbox_relay_failed',
          errorType: error instanceof Error ? error.name : 'unknown',
        });
      }

      await delay(1000, undefined, { signal: this.stop.signal }).catch(
        () => undefined,
      );
    }
  }

  async publishOnce(): Promise<boolean> {
    const token = randomUUID();
    const em = this.em.fork();

    // One autocommitted statement claims the row; no SQL lock spans the SQS request.
    const [row] = await em.execute<
      {
        event_id: string;
        attempts: number;
        payload: Omit<IntegrationEventEnvelope<string, object>, 'data'> & {
          data?: object;
          payload?: object;
        };
        lag_ms: string;
      }[]
    >(
      `
      WITH next_event AS (
        SELECT event_id FROM outbox_messages
        WHERE published_at IS NULL AND available_at <= now()
          AND (lease_until IS NULL OR lease_until <= now())
        ORDER BY available_at, event_id LIMIT 1 FOR UPDATE SKIP LOCKED
      ) UPDATE outbox_messages o
        SET lease_token = ?, lease_until = now() + interval '30 seconds', attempts = o.attempts + 1
      FROM next_event n WHERE o.event_id = n.event_id
      RETURNING o.event_id, o.attempts, o.payload,
        (extract(epoch FROM now() - o.created_at) * 1000)::bigint::text AS lag_ms
    `,
      [token],
    );
    if (!row) return false;

    // Already committed legacy events must remain publishable with their original envelope/eventId.
    const data = row.payload.data ?? row.payload.payload;
    const eventData = data && typeof data === 'object' ? data : {};
    const context = {
      eventId: row.event_id,
      attempts: row.attempts,
      lagMs: Number(row.lag_ms),
      correlationId: row.payload.correlationId,
      causationId: row.payload.causationId,
      transactionId:
        'transactionId' in eventData
          ? String(eventData.transactionId)
          : undefined,
      walletId:
        'walletId' in eventData ? String(eventData.walletId) : undefined,
      providerId:
        'providerId' in eventData ? String(eventData.providerId) : undefined,
    };

    try {
      if (row.payload.eventId !== row.event_id)
        throw new Error('Outbox payload eventId does not match row');
      if (!data || typeof data !== 'object' || Array.isArray(data))
        throw new Error('Outbox event has no valid data object');

      await this.queues.client.send(
        new SendMessageCommand({
          QueueUrl: await this.queues.eventUrl(),
          MessageBody: JSON.stringify(row.payload),
        }),
        { abortSignal: AbortSignal.timeout(5000) },
      );
      this.metrics.observeOutboxPublishLag(Number(row.lag_ms) / 1_000);
    } catch (error) {
      this.metrics.recordRetry('outbox_relay');
      const backoff = Math.min(900, 2 ** Math.min(row.attempts - 1, 10));
      this.logger.warn('outbox_publish_retry', {
        event: 'outbox_publish_retry',
        ...context,
        backoff,
        errorType: error instanceof Error ? error.name : 'unknown',
      });

      await em.execute(
        `UPDATE outbox_messages SET available_at = now() + (? * interval '1 second'), lease_until = NULL, lease_token = NULL
        WHERE event_id = ? AND lease_token = ? AND lease_until > now() AND published_at IS NULL`,
        [backoff, row.event_id, token],
      );
      return true;
    }

    const marked = await em.execute<{ event_id: string }[]>(
      `UPDATE outbox_messages SET published_at = now(), lease_until = NULL, lease_token = NULL
      WHERE event_id = ? AND lease_token = ? AND lease_until > now() AND published_at IS NULL RETURNING event_id`,
      [row.event_id, token],
    );
    if (marked.length)
      this.logger.log('outbox_published', {
        event: 'outbox_published',
        ...context,
      });
    else
      this.logger.warn('outbox_claim_expired_after_send', {
        event: 'outbox_claim_expired_after_send',
        ...context,
      });

    return true;
  }
}

import { EntityManager } from '@mikro-orm/postgresql';
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
} from '@prometheus-io/client';
import { Inject, Injectable } from '@nestjs/common';
import type { WagerTransactionStatus } from '../domain/entities/wager-transaction.types.js';
import { WagerQueues } from '../infrastructure/sqs/wager-queues.js';

export type WagerMetricSource =
  | 'http'
  | 'sqs'
  | 'reference_recovery'
  | 'wallet_opening';
export type RetryComponent =
  | 'postgres'
  | 'sqs_consumer'
  | 'outbox_relay'
  | 'pending_reference';

interface OperationalMetricsRow {
  outbox_pending: string;
  outbox_oldest_age_seconds: string;
  pending_references: string;
  pending_reference_oldest_age_seconds: string;
}

@Injectable()
export class WagerMetrics {
  private readonly registry = new Registry();
  private readonly transactions = new Counter<'status' | 'source'>({
    name: 'wager_transactions_total',
    help: 'Wager transaction outcomes committed by this instance.',
    labelNames: ['status', 'source'],
    registers: [this.registry],
  });
  private readonly reconciliationMismatches = new Counter({
    name: 'wager_reconciliation_mismatches_total',
    help: 'Wallet reconciliations where stored balance differs from the ledger.',
    registers: [this.registry],
  });
  private readonly duplicates = new Counter<'source'>({
    name: 'wager_duplicates_total',
    help: 'Idempotent or inbox duplicate deliveries observed by this instance.',
    labelNames: ['source'],
    registers: [this.registry],
  });
  private readonly retries = new Counter<'component'>({
    name: 'wager_retries_total',
    help: 'Retryable processing attempts observed by component.',
    labelNames: ['component'],
    registers: [this.registry],
  });
  private readonly lockConflicts = new Counter<'sqlstate'>({
    name: 'wager_database_lock_conflicts_total',
    help: 'PostgreSQL deadlock and serialization retries.',
    labelNames: ['sqlstate'],
    registers: [this.registry],
  });
  private readonly processingDuration = new Histogram<'source'>({
    name: 'wager_processing_duration_seconds',
    help: 'Duration of wager processing attempts.',
    labelNames: ['source'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });
  private readonly outboxPublishLag = new Histogram({
    name: 'wager_outbox_publish_lag_seconds',
    help: 'Age of outbox events when accepted by SQS.',
    buckets: [0.1, 0.5, 1, 5, 15, 60, 300, 900, 3600],
    registers: [this.registry],
  });
  private readonly outboxPending = new Gauge({
    name: 'wager_outbox_unpublished_messages',
    help: 'Current number of unpublished outbox messages.',
    registers: [this.registry],
  });
  private readonly outboxOldestAge = new Gauge({
    name: 'wager_outbox_oldest_unpublished_age_seconds',
    help: 'Age of the oldest unpublished outbox message.',
    registers: [this.registry],
  });
  private readonly pendingReferences = new Gauge({
    name: 'wager_pending_reference_transactions',
    help: 'Current number of pending-reference transactions.',
    registers: [this.registry],
  });
  private readonly pendingReferenceOldestAge = new Gauge({
    name: 'wager_pending_reference_oldest_age_seconds',
    help: 'Age of the oldest pending-reference transaction.',
    registers: [this.registry],
  });
  private readonly deadLetterMessages = new Gauge({
    name: 'wager_sqs_dlq_messages',
    help: 'Approximate visible message count in the wagering dead-letter queue.',
    registers: [this.registry],
  });
  private readonly collectionErrors = new Counter<'source'>({
    name: 'wager_metrics_collection_errors_total',
    help: 'Failures while refreshing operational gauges; financial processing is unaffected.',
    labelNames: ['source'],
    registers: [this.registry],
  });
  private readonly collectionSuccess = new Gauge<'source'>({
    name: 'wager_metrics_collection_success',
    help: 'Whether the latest operational gauge refresh succeeded.',
    labelNames: ['source'],
    registers: [this.registry],
  });

  constructor(
    @Inject(EntityManager) private readonly em: EntityManager,
    @Inject(WagerQueues) private readonly queues: WagerQueues,
  ) {
    this.collectionSuccess.set({ source: 'postgres' }, 0);
    this.collectionSuccess.set({ source: 'sqs' }, 0);
  }

  recordTransaction(status: WagerTransactionStatus, source: WagerMetricSource) {
    this.transactions.inc({ status, source });
  }

  recordReconciliationMismatch() {
    this.reconciliationMismatches.inc();
  }

  recordDuplicate(source: 'idempotency' | 'inbox') {
    this.duplicates.inc({ source });
  }

  recordRetry(component: RetryComponent) {
    this.retries.inc({ component });
  }

  recordLockConflict(sqlstate: '40P01' | '40001') {
    this.lockConflicts.inc({ sqlstate });
  }

  observeProcessingDuration(source: WagerMetricSource, seconds: number) {
    this.processingDuration.observe({ source }, seconds);
  }

  observeOutboxPublishLag(seconds: number) {
    this.outboxPublishLag.observe(seconds);
  }

  async scrape(): Promise<{ contentType: string; body: string }> {
    await Promise.all([this.refreshPostgresMetrics(), this.refreshSqsMetrics()]);
    return {
      contentType: this.registry.contentType,
      body: await this.registry.metrics(),
    };
  }

  private async refreshPostgresMetrics(): Promise<void> {
    try {
      const em = this.em.fork({
        signal: AbortSignal.timeout(1_000),
        inflightQueryAbortStrategy: 'cancel query',
      });
      const [row] = await em.execute<OperationalMetricsRow[]>(`
        SELECT
          outbox.pending::text AS outbox_pending,
          coalesce(extract(epoch FROM (statement_timestamp() - outbox.oldest_at)), 0)::text AS outbox_oldest_age_seconds,
          pending_refs.pending::text AS pending_references,
          coalesce(extract(epoch FROM (statement_timestamp() - pending_refs.oldest_at)), 0)::text AS pending_reference_oldest_age_seconds
        FROM (
          SELECT count(*) AS pending, min(created_at) AS oldest_at
          FROM outbox_messages WHERE published_at IS NULL
        ) AS outbox
        CROSS JOIN (
          SELECT count(*) AS pending, min(created_at) AS oldest_at
          FROM wager_transactions WHERE status = 'PENDING_REFERENCE'
        ) AS pending_refs
      `);
      if (!row) throw new Error('PostgreSQL metrics query returned no row');

      this.outboxPending.set(metricValue(row.outbox_pending));
      this.outboxOldestAge.set(metricValue(row.outbox_oldest_age_seconds));
      this.pendingReferences.set(metricValue(row.pending_references));
      this.pendingReferenceOldestAge.set(
        metricValue(row.pending_reference_oldest_age_seconds),
      );
      this.collectionSuccess.set({ source: 'postgres' }, 1);
    } catch {
      // Metrics collection is best-effort and must not affect financial work.
      this.collectionSuccess.set({ source: 'postgres' }, 0);
      this.collectionErrors.inc({ source: 'postgres' });
    }
  }

  private async refreshSqsMetrics(): Promise<void> {
    try {
      const count = await this.queues.deadLetterMessageCount(
        AbortSignal.timeout(1_000),
      );
      this.deadLetterMessages.set(count);
      this.collectionSuccess.set({ source: 'sqs' }, 1);
    } catch {
      // Metrics collection is best-effort and must not affect financial work.
      this.collectionSuccess.set({ source: 'sqs' }, 0);
      this.collectionErrors.inc({ source: 'sqs' });
    }
  }
}

function metricValue(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0)
    throw new Error('Invalid operational metric value');
  return parsed;
}

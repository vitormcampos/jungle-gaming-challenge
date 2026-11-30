import { EntityManager } from '@mikro-orm/postgresql';
import { WagerMetrics } from './wager-metrics.service.js';
import { WagerQueues } from '../infrastructure/sqs/wager-queues.js';

const operationalRow = {
  outbox_pending: '3',
  outbox_oldest_age_seconds: '12.5',
  pending_references: '2',
  pending_reference_oldest_age_seconds: '30',
};

function createMetrics(
  execute = vi.fn().mockResolvedValue([operationalRow]),
  deadLetterMessageCount = vi.fn().mockResolvedValue(4),
) {
  const em = { fork: vi.fn(() => ({ execute })) } as unknown as EntityManager;
  const queues = { deadLetterMessageCount } as unknown as WagerQueues;
  return new WagerMetrics(em, queues);
}

describe('WagerMetrics', () => {
  it('exports low-cardinality transaction, retry, latency, backlog, and DLQ metrics', async () => {
    const metrics = createMetrics();
    metrics.recordTransaction('PROCESSED', 'http');
    metrics.recordTransaction('REJECTED', 'sqs');
    metrics.recordDuplicate('idempotency');
    metrics.recordReconciliationMismatch();
    metrics.recordRetry('outbox_relay');
    metrics.recordLockConflict('40P01');
    metrics.observeProcessingDuration('http', 0.025);
    metrics.observeOutboxPublishLag(2.5);

    const result = await metrics.scrape();

    expect(result.contentType).toContain('text/plain');
    expect(result.body).toContain(
      'wager_transactions_total{status="PROCESSED",source="http"} 1',
    );
    expect(result.body).toContain(
      'wager_transactions_total{status="REJECTED",source="sqs"} 1',
    );
    expect(result.body).toContain(
      'wager_duplicates_total{source="idempotency"} 1',
    );
    expect(result.body).toContain('wager_reconciliation_mismatches_total 1');
    expect(result.body).toContain(
      'wager_retries_total{component="outbox_relay"} 1',
    );
    expect(result.body).toContain(
      'wager_database_lock_conflicts_total{sqlstate="40P01"} 1',
    );
    expect(result.body).toContain('wager_outbox_unpublished_messages 3');
    expect(result.body).toContain(
      'wager_outbox_oldest_unpublished_age_seconds 12.5',
    );
    expect(result.body).toContain('wager_pending_reference_transactions 2');
    expect(result.body).toContain('wager_sqs_dlq_messages 4');
    expect(result.body).not.toMatch(/walletId|providerId|transactionId|25\.00/);
  });

  it('keeps the metrics endpoint available when gauge collectors fail', async () => {
    const metrics = createMetrics(
      vi.fn().mockRejectedValue(new Error('database unavailable')),
      vi.fn().mockRejectedValue(new Error('SQS unavailable')),
    );

    const result = await metrics.scrape();

    expect(result.body).toContain(
      'wager_metrics_collection_success{source="postgres"} 0',
    );
    expect(result.body).toContain(
      'wager_metrics_collection_success{source="sqs"} 0',
    );
    expect(result.body).toContain(
      'wager_metrics_collection_errors_total{source="postgres"} 1',
    );
    expect(result.body).toContain(
      'wager_metrics_collection_errors_total{source="sqs"} 1',
    );
    expect(result.body).not.toContain('database unavailable');
    expect(result.body).not.toContain('SQS unavailable');
  });
});

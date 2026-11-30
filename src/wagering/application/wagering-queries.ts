import { Inject, Injectable, Logger } from '@nestjs/common';
import { WagerMetrics } from '../observability/wager-metrics.service.js';
import {
  WageringRead,
  type TransactionLookup,
  type LedgerCursor,
} from './ports/wagering-read.js';

@Injectable()
export class WageringQueries {
  private readonly logger = new Logger(WageringQueries.name);
  constructor(
    @Inject(WageringRead) private readonly read: WageringRead,
    @Inject(WagerMetrics) private readonly metrics: WagerMetrics,
  ) {}

  wallet(id: string) {
    return this.read.wallet(id);
  }
  transaction(filter: TransactionLookup) {
    return this.read.transaction(filter);
  }
  ledger(walletId: string, limit: number, after?: LedgerCursor) {
    return this.read.ledger(walletId, limit, after);
  }

  async reconcile(walletId: string, correlationId: string) {
    const result = await this.read.reconcile(walletId);
    if (!result.consistent) {
      this.metrics.recordReconciliationMismatch();
      this.logger.warn('reconciliation_mismatch', {
        event: 'reconciliation_mismatch',
        walletId,
        correlationId,
      });
    }
    return result;
  }
}

import { EntityManager } from '@mikro-orm/postgresql';
import { Inject, Injectable } from '@nestjs/common';
import { postgresTransaction } from '../../../../db/postgres-transaction.js';
import {
  WageringPersistence,
  type WageringTransaction,
} from '../../application/ports/wagering-persistence.js';
import { WagerMetrics } from '../../observability/wager-metrics.service.js';
import { MikroWalletRepository } from './wallet.repository.js';
import { MikroWagerRepository } from './wager.repository.js';
import { MikroInboxRepository } from './inbox.repository.js';
import { MikroLedgerRepository } from './ledger.repository.js';
import { MikroOutboxRepository } from './outbox.repository.js';
import { translatePersistenceError } from './persistence-errors.js';

const COLLISION_CONSTRAINTS = [
  'wager_idempotency_keys_pkey',
  'wagers_provider_external_unique',
  'wagers_active_reversal_unique',
];

@Injectable()
export class MikroWageringPersistence extends WageringPersistence {
  constructor(
    @Inject(EntityManager) private readonly em: EntityManager,
    @Inject(WagerMetrics) private readonly metrics: WagerMetrics,
  ) {
    super();
  }

  async transaction<T>(
    work: (transaction: WageringTransaction) => Promise<T>,
  ): Promise<T> {
    try {
      return await postgresTransaction(
        this.em,
        // A new repository set shares the callback manager on every retry, never the root manager.
        (em) =>
          work({
            wallets: new MikroWalletRepository(em),
            wagers: new MikroWagerRepository(em),
            inbox: new MikroInboxRepository(em),
            ledger: new MikroLedgerRepository(em),
            outbox: new MikroOutboxRepository(em),
          }),
        COLLISION_CONSTRAINTS,
        (sqlState, retrying) => {
          this.metrics.recordLockConflict(sqlState);
          if (retrying) this.metrics.recordRetry('postgres');
        },
      );
    } catch (error) {
      translatePersistenceError(error);
    }
  }
}

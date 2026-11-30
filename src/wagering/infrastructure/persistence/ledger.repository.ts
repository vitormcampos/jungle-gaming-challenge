import type { EntityManager } from '@mikro-orm/postgresql';
import type { LedgerRepository } from '../../application/ports/wagering-persistence.js';
import type { WalletLedgerEntry } from '../../domain/entities/wallet-ledger-entry.entity.js';
import { LedgerRecord } from './entities/ledger-record.entity.js';

export class MikroLedgerRepository implements LedgerRepository {
  constructor(private readonly em: EntityManager) {}

  append(entry: WalletLedgerEntry, now: Date): void {
    this.em.create(LedgerRecord, {
      id: entry.id,
      walletId: entry.walletId,
      transactionId: entry.transactionId,
      direction: entry.direction,
      currency: entry.amount.currency,
      amount: entry.amount.toString(),
      balanceBefore: entry.balanceBefore.toString(),
      balanceAfter: entry.balanceAfter.toString(),
      createdAt: now,
    });
  }
}

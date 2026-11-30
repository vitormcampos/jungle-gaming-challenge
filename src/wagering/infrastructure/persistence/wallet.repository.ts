import { LockMode, type EntityManager } from '@mikro-orm/postgresql';
import type { WalletRepository } from '../../application/ports/wagering-persistence.js';
import { Wallet } from '../../domain/entities/wallet.entity.js';
import type { WalletLedgerEntry } from '../../domain/entities/wallet-ledger-entry.entity.js';
import { Money } from '../../domain/value-objects/money.js';
import { WalletRecord } from './entities/wallet-record.entity.js';

export class MikroWalletRepository implements WalletRepository {
  constructor(private readonly em: EntityManager) {}

  async lock(id: string): Promise<Wallet | null> {
    const row = await this.em.findOne(WalletRecord, id, {
      lockMode: LockMode.PESSIMISTIC_WRITE,
    });
    return (
      row &&
      Wallet.rehydrate({
        ...row,
        balance: Money.from({ amount: row.balance, currency: row.currency }),
      })
    );
  }

  insert(wallet: Wallet, now: Date): void {
    this.em.create(WalletRecord, {
      id: wallet.id,
      playerId: wallet.playerId,
      currency: wallet.currency,
      balance: wallet.balance.toString(),
      version: wallet.version,
      createdAt: now,
      updatedAt: now,
    });
  }

  async changeBalance(
    wallet: Wallet,
    entry: WalletLedgerEntry,
    now: Date,
  ): Promise<void> {
    const updated = await this.em.nativeUpdate(
      WalletRecord,
      {
        id: wallet.id,
        version: wallet.version - 1n,
        balance: entry.balanceBefore.toString(),
      },
      {
        balance: wallet.balance.toString(),
        version: wallet.version,
        updatedAt: now,
      },
    );
    if (updated !== 1) throw new Error('Locked wallet changed unexpectedly');
  }
}

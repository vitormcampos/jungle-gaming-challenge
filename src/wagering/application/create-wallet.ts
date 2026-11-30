import { randomUUID } from 'node:crypto';
import { EntityManager } from '@mikro-orm/postgresql';
import { Inject, Injectable } from '@nestjs/common';
import { Wallet } from '../domain/entities/wallet.entity.js';
import { WalletLedgerEntry } from '../domain/entities/wallet-ledger-entry.entity.js';
import { WagerTransaction } from '../domain/entities/wager-transaction.entity.js';
import {
  WalletBalanceChanged,
  WagerTransactionProcessed,
} from '../domain/events/integration-event.js';
import { Money } from '../domain/value-objects/money.js';
import { exceedsWageringMoneyLimit } from '../domain/value-objects/wagering-money-limit.js';
import { WalletRecord } from '../infrastructure/persistence/entities/wallet-record.entity.js';
import { WagerRecord } from '../infrastructure/persistence/entities/wager-record.entity.js';
import {
  recordEvent,
  recordLedger,
} from '../infrastructure/persistence/financial-records.js';
import {
  postgresTransaction,
  violatedConstraint,
} from '../infrastructure/persistence/postgres-transaction.js';
import { WageringError } from './wagering-error.js';
import type { CreateWalletCommand, WalletResult } from './wagering.types.js';

@Injectable()
export class CreateWallet {
  constructor(@Inject(EntityManager) private readonly em: EntityManager) {}

  async execute(command: CreateWalletCommand): Promise<WalletResult> {
    const openingBalance = Money.from(command.openingBalance);
    if (exceedsWageringMoneyLimit(openingBalance))
      throw new WageringError('AMOUNT_OUT_OF_RANGE');
    const wallet = Wallet.open({
      id: randomUUID(),
      playerId: command.playerId,
      openingBalance,
    });
    try {
      return await postgresTransaction(this.em, async (em) => {
        const now = new Date();
        em.create(WalletRecord, {
          id: wallet.id,
          playerId: wallet.playerId,
          currency: wallet.currency,
          balance: wallet.balance.toString(),
          version: wallet.version,
          createdAt: now,
          updatedAt: now,
        });
        if (wallet.balance.isPositive())
          this.recordOpening(em, wallet, command, now);
        return {
          walletId: wallet.id,
          playerId: wallet.playerId,
          balance: wallet.balance.toJSON(),
          version: wallet.version.toString(),
        };
      });
    } catch (error) {
      if (violatedConstraint(error) === 'wallets_player_currency_unique')
        throw new WageringError('WALLET_ALREADY_EXISTS');
      throw error;
    }
  }

  private recordOpening(
    em: EntityManager,
    wallet: Wallet,
    command: CreateWalletCommand,
    now: Date,
  ): void {
    const opening = WagerTransaction.open({
      id: randomUUID(),
      walletId: wallet.id,
      playerId: wallet.playerId,
      money: wallet.balance,
    });
    const entry = WalletLedgerEntry.opening({
      id: randomUUID(),
      walletId: wallet.id,
      transaction: opening,
      balanceAfter: wallet.balance,
    });
    if (!entry) throw new Error('Positive opening must produce a ledger entry');
    opening.markProcessed();
    em.create(WagerRecord, {
      id: opening.id,
      walletId: wallet.id,
      playerId: wallet.playerId,
      kind: opening.kind,
      status: opening.status,
      currency: wallet.currency,
      amount: wallet.balance.toString(),
      createdAt: now,
      updatedAt: now,
    });
    recordLedger(em, entry, now);
    const metadata = {
      correlationId: command.correlationId ?? opening.id,
      causationId: command.causationId,
      occurredAt: now,
    };
    recordEvent(
      em,
      new WagerTransactionProcessed(
        { ...metadata, eventId: randomUUID(), aggregateId: opening.id },
        opening,
      ),
      now,
    );
    recordEvent(
      em,
      new WalletBalanceChanged(
        { ...metadata, eventId: randomUUID(), aggregateId: wallet.id },
        wallet,
      ),
      now,
    );
  }
}

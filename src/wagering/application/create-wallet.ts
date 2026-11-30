import { randomUUID } from 'node:crypto';
import { EntityManager } from '@mikro-orm/postgresql';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  postgresTransaction,
  violatedConstraint,
} from '../../../db/postgres-transaction.js';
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
import { WageringError } from './wagering-error.js';
import type { CreateWalletCommand, WalletResult } from './wagering.types.js';
import { WagerMetrics } from '../observability/wager-metrics.service.js';

@Injectable()
export class CreateWallet {
  private readonly logger = new Logger(CreateWallet.name);

  constructor(
    @Inject(EntityManager) private readonly em: EntityManager,
    @Optional() @Inject(WagerMetrics) private readonly metrics?: WagerMetrics,
  ) {}

  async execute(command: CreateWalletCommand): Promise<WalletResult> {
    const openingBalance = Money.from(command.openingBalance);
    if (exceedsWageringMoneyLimit(openingBalance))
      throw new WageringError('AMOUNT_OUT_OF_RANGE');

    const wallet = Wallet.open({
      id: randomUUID(),
      playerId: command.playerId,
      openingBalance,
    });

    const startedAt = performance.now();
    try {
      const result = await postgresTransaction(this.em, async (em) => {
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
      }, [], (sqlState, retrying) => {
        this.metrics?.recordLockConflict(sqlState);
        if (retrying) this.metrics?.recordRetry('postgres');
      });

      if (openingBalance.isPositive())
        this.metrics?.recordTransaction('PROCESSED', 'wallet_opening');
      this.logger.log('wallet_created', {
        event: 'wallet_created',
        correlationId: command.correlationId,
        walletId: wallet.id,
        openingTransaction: openingBalance.isPositive(),
      });
      return result;
    } catch (error) {
      if (violatedConstraint(error) === 'wallets_player_currency_unique')
        throw new WageringError('WALLET_ALREADY_EXISTS');
      throw error;
    } finally {
      this.metrics?.observeProcessingDuration(
        'wallet_opening',
        (performance.now() - startedAt) / 1_000,
      );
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

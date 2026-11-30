import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  WageringPersistence,
  type WageringTransaction,
} from './ports/wagering-persistence.js';
import { Wallet } from '../domain/entities/wallet.entity.js';
import { WalletLedgerEntry } from '../domain/entities/wallet-ledger-entry.entity.js';
import { WagerTransaction } from '../domain/entities/wager-transaction.entity.js';
import {
  WalletBalanceChanged,
  WagerTransactionProcessed,
} from '../domain/events/integration-event.js';
import { Money } from '../domain/value-objects/money.js';
import { exceedsWageringMoneyLimit } from '../domain/value-objects/wagering-money-limit.js';
import { WageringError } from './wagering-error.js';
import type { CreateWalletCommand, WalletResult } from './wagering.types.js';
import { WagerMetrics } from '../observability/wager-metrics.service.js';

@Injectable()
export class CreateWallet {
  private readonly logger = new Logger(CreateWallet.name);

  constructor(
    @Inject(WageringPersistence)
    private readonly persistence: WageringPersistence,
    @Inject(WagerMetrics) private readonly metrics: WagerMetrics,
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
      const result = await this.persistence.transaction(async (transaction) => {
        const now = new Date();
        transaction.wallets.insert(wallet, now);
        if (wallet.balance.isPositive())
          this.recordOpening(transaction, wallet, command, now);

        return {
          walletId: wallet.id,
          playerId: wallet.playerId,
          balance: wallet.balance.toJSON(),
          version: wallet.version.toString(),
        };
      });

      if (openingBalance.isPositive())
        this.metrics.recordTransaction('PROCESSED', 'wallet_opening');
      this.logger.log('wallet_created', {
        event: 'wallet_created',
        correlationId: command.correlationId,
        walletId: wallet.id,
        openingTransaction: openingBalance.isPositive(),
      });
      return result;
    } finally {
      this.metrics.observeProcessingDuration(
        'wallet_opening',
        (performance.now() - startedAt) / 1_000,
      );
    }
  }

  private recordOpening(
    transaction: WageringTransaction,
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

    transaction.wagers.insert({ wager: opening, now });
    transaction.ledger.append(entry, now);

    const metadata = {
      correlationId: command.correlationId ?? opening.id,
      causationId: command.causationId,
      occurredAt: now,
    };

    transaction.outbox.append(
      new WagerTransactionProcessed(
        { ...metadata, eventId: randomUUID(), aggregateId: opening.id },
        opening,
      ),
      now,
    );
    transaction.outbox.append(
      new WalletBalanceChanged(
        { ...metadata, eventId: randomUUID(), aggregateId: wallet.id },
        wallet,
        entry,
      ),
      now,
    );
  }
}

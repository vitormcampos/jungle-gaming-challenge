import {
  CurrencyMismatchError,
  DomainError,
  InvalidTransactionStateError,
  WagerRuleError,
} from '../domain-error.js';
import { Money } from '../value-objects/money.js';
import { exceedsWageringMoneyLimit } from '../value-objects/wagering-money-limit.js';
import type { WagerTransaction } from './wager-transaction.entity.js';
import { WalletLedgerEntry } from './wallet-ledger-entry.entity.js';
import type { LedgerDirection } from './wallet-ledger-entry.types.js';
import type {
  ApplyWagerTransactionOptions,
  WalletCreateProps,
  WalletOpenProps,
  WalletSnapshot,
} from './wallet.types.js';

export class Wallet {
  readonly id: string;
  readonly playerId: string;
  readonly currency: string;

  #balance: Money;
  #version: bigint;

  private constructor(props: WalletSnapshot) {
    this.assertValidSnapshot(props);
    this.id = props.id;
    this.playerId = props.playerId;
    this.currency = props.currency;
    this.#balance = props.balance;
    this.#version = props.version;
    Object.freeze(this);
  }

  static create(props: WalletCreateProps): Wallet {
    return new Wallet({
      ...props,
      balance: Money.zero(props.currency),
      version: 1n,
    });
  }

  static open(props: WalletOpenProps): Wallet {
    if (props.openingBalance.isNegative()) {
      throw new DomainError(
        'INVALID_WALLET',
        'Opening balance cannot be negative',
      );
    }

    return new Wallet({
      id: props.id,
      playerId: props.playerId,
      currency: props.openingBalance.currency,
      balance: props.openingBalance,
      version: 1n,
    });
  }

  static rehydrate(props: WalletSnapshot): Wallet {
    return new Wallet(props);
  }

  get balance(): Money {
    return this.#balance;
  }

  get version(): bigint {
    return this.#version;
  }

  apply(
    transaction: WagerTransaction,
    options: ApplyWagerTransactionOptions = {},
  ): WalletLedgerEntry | undefined {
    this.assertCanApply(transaction);

    if (transaction.kind === 'LOSS') {
      if (options.referencedTransaction) {
        throw new WagerRuleError(
          'INVALID_REFERENCE',
          'LOSS transactions cannot reference another transaction',
        );
      }
      transaction.markProcessed();
      return undefined;
    }

    let direction: LedgerDirection;
    if (transaction.kind === 'BET') {
      direction = 'DEBIT';
    } else if (transaction.kind === 'WIN') {
      this.validateOptionalWinReference(transaction, options);
      direction = 'CREDIT';
    } else if (transaction.kind === 'REFUND') {
      this.validateRequiredReference(transaction, options);
      direction = 'CREDIT';
    } else if (transaction.kind === 'ROLLBACK') {
      const reference = this.validateRequiredReference(transaction, options);
      direction = reference.kind === 'BET' ? 'CREDIT' : 'DEBIT';
    } else {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'OPENING transactions can only initialize a wallet',
      );
    }

    if (!options.ledgerEntryId?.trim()) {
      throw new DomainError(
        'INVALID_LEDGER_ENTRY',
        'A ledger entry ID is required for balance-changing transactions',
      );
    }

    const balanceBefore = this.#balance;
    if (
      direction === 'DEBIT' &&
      balanceBefore.compareTo(transaction.money) < 0
    ) {
      const failureCode =
        transaction.kind === 'ROLLBACK'
          ? 'REVERSAL_WOULD_OVERDRAW'
          : 'INSUFFICIENT_FUNDS';
      throw new WagerRuleError(failureCode, 'Wallet balance is insufficient');
    }

    const balanceAfter =
      direction === 'CREDIT'
        ? balanceBefore.add(transaction.money)
        : balanceBefore.subtract(transaction.money);
    if (direction === 'CREDIT' && exceedsWageringMoneyLimit(balanceAfter)) {
      throw new WagerRuleError(
        'BALANCE_LIMIT_EXCEEDED',
        'Credit would exceed the wallet balance limit',
      );
    }
    const entry = WalletLedgerEntry.create({
      id: options.ledgerEntryId,
      walletId: this.id,
      transactionId: transaction.id,
      direction,
      amount: transaction.money,
      balanceBefore,
      balanceAfter,
    });

    transaction.markProcessed();
    this.#balance = balanceAfter;
    this.#version += 1n;
    return entry;
  }

  private validateOptionalWinReference(
    transaction: WagerTransaction,
    options: ApplyWagerTransactionOptions,
  ): void {
    if (transaction.referenceExternalTransactionId) {
      if (!options.referencedTransaction) {
        throw new WagerRuleError(
          'INVALID_REFERENCE',
          'Referenced transaction is required',
        );
      }
      transaction.validateReference(
        options.referencedTransaction,
        options.relatedTransactions,
      );
    } else if (options.referencedTransaction) {
      throw new WagerRuleError(
        'INVALID_REFERENCE',
        'Unexpected referenced transaction',
      );
    }
  }

  private validateRequiredReference(
    transaction: WagerTransaction,
    options: ApplyWagerTransactionOptions,
  ): WagerTransaction {
    if (!options.referencedTransaction) {
      throw new WagerRuleError(
        'INVALID_REFERENCE',
        'Referenced transaction is required',
      );
    }
    transaction.validateReference(
      options.referencedTransaction,
      options.relatedTransactions,
    );
    return options.referencedTransaction;
  }

  private assertCanApply(transaction: WagerTransaction): void {
    if (
      transaction.walletId !== this.id ||
      transaction.playerId !== this.playerId
    ) {
      throw new WagerRuleError(
        'WALLET_PLAYER_MISMATCH',
        'Transaction must belong to this wallet and player',
      );
    }
    if (transaction.money.currency !== this.currency) {
      throw new CurrencyMismatchError();
    }
    if (
      transaction.status !== 'PENDING' &&
      transaction.status !== 'PENDING_REFERENCE'
    ) {
      throw new InvalidTransactionStateError();
    }
  }

  private assertValidSnapshot(props: WalletSnapshot): void {
    if (
      !props.id?.trim() ||
      !props.playerId?.trim() ||
      !props.currency?.trim() ||
      !(props.balance instanceof Money) ||
      typeof props.version !== 'bigint' ||
      props.version < 1n ||
      props.balance.isNegative()
    ) {
      throw new DomainError('INVALID_WALLET', 'Wallet snapshot is invalid');
    }

    if (Money.zero(props.currency).currency !== props.balance.currency) {
      throw new CurrencyMismatchError();
    }
  }
}

import { CurrencyMismatchError, DomainError } from '../domain-error.js';
import { Money } from '../value-objects/money.js';
import {
  LedgerDirection,
  type OpeningLedgerEntryProps,
  type WalletLedgerEntryProps,
} from './wallet-ledger-entry.types.js';

export class WalletLedgerEntry {
  readonly id: string;
  readonly walletId: string;
  readonly transactionId: string;
  readonly direction: LedgerDirection;
  readonly amount: Money;
  readonly balanceBefore: Money;
  readonly balanceAfter: Money;

  private constructor(props: WalletLedgerEntryProps) {
    this.assertValid(props);
    this.id = props.id;
    this.walletId = props.walletId;
    this.transactionId = props.transactionId;
    this.direction = props.direction;
    this.amount = props.amount;
    this.balanceBefore = props.balanceBefore;
    this.balanceAfter = props.balanceAfter;
    Object.freeze(this);
  }

  static create(props: WalletLedgerEntryProps): WalletLedgerEntry {
    return new WalletLedgerEntry(props);
  }

  static opening(
    props: OpeningLedgerEntryProps,
  ): WalletLedgerEntry | undefined {
    const { transaction, balanceAfter } = props;
    if (
      transaction.kind !== 'OPENING' ||
      transaction.walletId !== props.walletId ||
      (transaction.status !== 'PENDING' &&
        transaction.status !== 'PROCESSED') ||
      !transaction.money.equals(balanceAfter)
    ) {
      throw new DomainError(
        'INVALID_LEDGER_ENTRY',
        'Opening ledger entry must match its opening transaction and wallet',
      );
    }
    if (transaction.money.isZero()) return undefined;

    return WalletLedgerEntry.create({
      id: props.id,
      walletId: props.walletId,
      transactionId: transaction.id,
      direction: 'CREDIT',
      amount: transaction.money,
      balanceBefore: Money.zero(transaction.money.currency),
      balanceAfter,
    });
  }

  static rehydrate(props: WalletLedgerEntryProps): WalletLedgerEntry {
    return new WalletLedgerEntry(props);
  }

  private assertValid(props: WalletLedgerEntryProps): void {
    if (
      !props.id?.trim() ||
      !props.walletId?.trim() ||
      !props.transactionId?.trim() ||
      !Object.values(LedgerDirection).includes(props.direction) ||
      !(props.amount instanceof Money) ||
      !(props.balanceBefore instanceof Money) ||
      !(props.balanceAfter instanceof Money) ||
      !props.amount.isPositive() ||
      props.balanceBefore.isNegative() ||
      props.balanceAfter.isNegative()
    ) {
      throw new DomainError('INVALID_LEDGER_ENTRY', 'Ledger entry is invalid');
    }

    if (
      props.amount.currency !== props.balanceBefore.currency ||
      props.amount.currency !== props.balanceAfter.currency
    ) {
      throw new CurrencyMismatchError();
    }

    const expectedAfter =
      props.direction === 'CREDIT'
        ? props.balanceBefore.add(props.amount)
        : props.balanceBefore.subtract(props.amount);
    if (!expectedAfter.equals(props.balanceAfter)) {
      throw new DomainError(
        'INVALID_LEDGER_ENTRY',
        'Ledger entry balances do not match its direction and amount',
      );
    }
  }
}

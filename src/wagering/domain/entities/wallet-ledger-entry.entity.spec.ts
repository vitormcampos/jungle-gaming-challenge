import { CurrencyMismatchError, DomainError } from '../domain-error.js';
import { Money } from '../value-objects/money.js';
import { WagerTransaction } from './wager-transaction.entity.js';
import { WalletLedgerEntry } from './wallet-ledger-entry.entity.js';
import type { WalletLedgerEntryProps } from './wallet-ledger-entry.types.js';

const money = (amount: string, currency = 'BRL') =>
  Money.from({ amount, currency });

const validProps: WalletLedgerEntryProps = {
  id: 'ledger-1',
  walletId: 'wallet-1',
  transactionId: 'transaction-1',
  direction: 'CREDIT',
  amount: money('5.00'),
  balanceBefore: money('10.00'),
  balanceAfter: money('15.00'),
};

describe('WalletLedgerEntry', () => {
  it('creates a valid immutable credit entry', () => {
    const entry = WalletLedgerEntry.create(validProps);

    expect(entry.direction).toBe('CREDIT');
    expect(entry.amount.toString()).toBe('5.00');
    expect(entry.balanceAfter.toString()).toBe('15.00');
    expect(Object.isFrozen(entry)).toBe(true);
  });

  it('represents a positive opening transaction as a CREDIT entry', () => {
    const opening = WagerTransaction.open({
      id: 'opening-transaction',
      playerId: 'player-1',
      walletId: 'wallet-1',
      money: money('15.00'),
    });
    const entry = WalletLedgerEntry.opening({
      id: 'opening-ledger',
      walletId: 'wallet-1',
      transaction: opening,
      balanceAfter: opening.money,
    });

    expect(entry?.direction).toBe('CREDIT');
    expect(entry?.balanceAfter.toString()).toBe('15.00');
    expect(
      WalletLedgerEntry.opening({
        id: 'zero-opening-ledger',
        walletId: 'wallet-1',
        transaction: WagerTransaction.open({
          id: 'zero-opening',
          playerId: 'player-1',
          walletId: 'wallet-1',
          money: Money.zero('BRL'),
        }),
        balanceAfter: Money.zero('BRL'),
      }),
    ).toBeUndefined();
  });

  it('validates debit arithmetic and rehydrates persisted entries', () => {
    const props: WalletLedgerEntryProps = {
      ...validProps,
      direction: 'DEBIT',
      balanceBefore: money('10.00'),
      balanceAfter: money('5.00'),
    };
    const entry = WalletLedgerEntry.rehydrate(props);

    expect(entry.direction).toBe('DEBIT');
    expect(entry.balanceAfter.toString()).toBe('5.00');
  });

  it('rejects inconsistent arithmetic and non-positive amounts', () => {
    expect(() =>
      WalletLedgerEntry.create({ ...validProps, balanceAfter: money('14.99') }),
    ).toThrow(DomainError);
    expect(() =>
      WalletLedgerEntry.create({ ...validProps, amount: Money.zero('BRL') }),
    ).toThrow(DomainError);
  });

  it('rejects currency mismatch and negative balances', () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...validProps,
        amount: money('5.00', 'USD'),
      }),
    ).toThrow(CurrencyMismatchError);
    expect(() =>
      WalletLedgerEntry.create({
        ...validProps,
        balanceBefore: money('0.00').subtract(money('0.01')),
      }),
    ).toThrow(DomainError);
  });
});

import {
  CurrencyMismatchError,
  DomainError,
  InvalidTransactionStateError,
} from '../domain-error.js';
import { Money } from '../value-objects/money.js';
import { WagerTransaction } from './wager-transaction.entity.js';
import { Wallet } from './wallet.entity.js';

const money = (amount: string, currency = 'BRL') =>
  Money.from({ amount, currency });

function transaction(
  overrides: Partial<{
    id: string;
    providerId: string;
    externalTransactionId: string;
    playerId: string;
    walletId: string;
    roundId: string;
    gameId: string;
    kind: 'BET' | 'WIN' | 'LOSS' | 'REFUND' | 'ROLLBACK';
    money: Money;
    referenceExternalTransactionId: string;
  }> = {},
): WagerTransaction {
  return WagerTransaction.create({
    id: 'transaction-1',
    providerId: 'provider-1',
    externalTransactionId: 'external-1',
    playerId: 'player-1',
    walletId: 'wallet-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind: 'BET',
    money: money('20.00'),
    ...overrides,
  });
}

describe('Wallet', () => {
  it('creates with zero balance and version 1; opening balance is immutable initial state', () => {
    const empty = Wallet.create({
      id: 'wallet-1',
      playerId: 'player-1',
      currency: 'BRL',
    });
    const opened = Wallet.open({
      id: 'wallet-2',
      playerId: 'player-1',
      openingBalance: money('100.00'),
    });

    expect(empty.balance.toString()).toBe('0.00');
    expect(empty.version).toBe(1n);
    expect(opened.balance.toString()).toBe('100.00');
    expect(opened.version).toBe(1n);
    expect(Object.isFrozen(opened)).toBe(true);
  });

  it('rehydrates a valid persisted snapshot without changing its version', () => {
    const wallet = Wallet.rehydrate({
      id: 'wallet-1',
      playerId: 'player-1',
      currency: 'USD',
      balance: money('12.34', 'USD'),
      version: 8n,
    });

    expect(wallet.balance.toJSON()).toEqual({
      amount: '12.34',
      currency: 'USD',
    });
    expect(wallet.version).toBe(8n);
  });

  it('debits BET and emits an immutable ledger entry', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      openingBalance: money('100.00'),
    });
    const entry = wallet.apply(transaction(), { ledgerEntryId: 'ledger-1' });

    expect(entry?.direction).toBe('DEBIT');
    expect(entry?.balanceBefore.toString()).toBe('100.00');
    expect(entry?.balanceAfter.toString()).toBe('80.00');
    expect(wallet.balance.toString()).toBe('80.00');
    expect(wallet.version).toBe(2n);
    expect(Object.isFrozen(entry)).toBe(true);
  });

  it('does not apply the same BET instance twice', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      openingBalance: money('100.00'),
    });
    const bet = transaction();

    wallet.apply(bet, { ledgerEntryId: 'ledger-1' });

    expect(bet.status).toBe('PROCESSED');
    expect(() => wallet.apply(bet, { ledgerEntryId: 'ledger-2' })).toThrow(
      InvalidTransactionStateError,
    );
    expect(wallet.balance.toString()).toBe('80.00');
    expect(wallet.version).toBe(2n);
  });

  it('credits WIN and increments version only when balance changes', () => {
    const wallet = Wallet.create({
      id: 'wallet-1',
      playerId: 'player-1',
      currency: 'BRL',
    });
    const entry = wallet.apply(
      transaction({ kind: 'WIN', money: money('5.25') }),
      { ledgerEntryId: 'ledger-1' },
    );

    expect(entry?.direction).toBe('CREDIT');
    expect(wallet.balance.toString()).toBe('5.25');
    expect(wallet.version).toBe(2n);
  });

  it('records LOSS without a ledger entry or version change', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      openingBalance: money('100.00'),
    });
    const loss = transaction({ kind: 'LOSS' });
    const entry = wallet.apply(loss);

    expect(loss.status).toBe('PROCESSED');
    expect(entry).toBeUndefined();
    expect(wallet.balance.toString()).toBe('100.00');
    expect(wallet.version).toBe(1n);
  });

  it('rejects insufficient BET without mutating wallet state', () => {
    const wallet = Wallet.create({
      id: 'wallet-1',
      playerId: 'player-1',
      currency: 'BRL',
    });

    const bet = transaction({ money: money('0.01') });
    expect(() => wallet.apply(bet, { ledgerEntryId: 'ledger-1' })).toThrow(
      expect.objectContaining({ failureCode: 'INSUFFICIENT_FUNDS' }),
    );
    expect(bet.status).toBe('PENDING');
    expect(wallet.balance.toString()).toBe('0.00');
    expect(wallet.version).toBe(1n);
  });

  it('credits REFUND only for a valid processed BET and exact amount', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      openingBalance: money('30.00'),
    });
    const bet = transaction({ externalTransactionId: 'bet-external' });
    bet.markProcessed();
    const refund = transaction({
      id: 'refund-1',
      externalTransactionId: 'refund-external',
      kind: 'REFUND',
      money: money('20.00'),
      referenceExternalTransactionId: 'bet-external',
    });
    const entry = wallet.apply(refund, {
      ledgerEntryId: 'ledger-refund',
      referencedTransaction: bet,
    });

    expect(entry?.direction).toBe('CREDIT');
    expect(wallet.balance.toString()).toBe('50.00');
    expect(wallet.version).toBe(2n);
  });

  it('rolls back a BET by crediting and a WIN by debiting', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      openingBalance: money('100.00'),
    });
    const bet = transaction({ externalTransactionId: 'bet-external' });
    bet.markProcessed();
    const rollbackBet = transaction({
      id: 'rollback-bet',
      kind: 'ROLLBACK',
      referenceExternalTransactionId: 'bet-external',
    });
    const credit = wallet.apply(rollbackBet, {
      ledgerEntryId: 'ledger-rollback-bet',
      referencedTransaction: bet,
    });
    expect(credit?.direction).toBe('CREDIT');
    expect(wallet.balance.toString()).toBe('120.00');

    const win = transaction({
      id: 'win-1',
      externalTransactionId: 'win-external',
      kind: 'WIN',
      money: money('10.00'),
    });
    win.markProcessed();
    const rollbackWin = transaction({
      id: 'rollback-win',
      kind: 'ROLLBACK',
      money: money('10.00'),
      referenceExternalTransactionId: 'win-external',
    });
    const debit = wallet.apply(rollbackWin, {
      ledgerEntryId: 'ledger-rollback-win',
      referencedTransaction: win,
    });

    expect(debit?.direction).toBe('DEBIT');
    expect(wallet.balance.toString()).toBe('110.00');
    expect(wallet.version).toBe(3n);
  });

  it('rolls back a processed REFUND by debiting its amount', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      openingBalance: money('60.00'),
    });
    const refund = transaction({
      id: 'refund-1',
      externalTransactionId: 'refund-external',
      kind: 'REFUND',
      referenceExternalTransactionId: 'bet-external',
    });
    refund.markProcessed();
    const rollback = transaction({
      id: 'rollback-refund',
      kind: 'ROLLBACK',
      referenceExternalTransactionId: 'refund-external',
    });

    const entry = wallet.apply(rollback, {
      ledgerEntryId: 'ledger-rollback-refund',
      referencedTransaction: refund,
    });

    expect(entry?.direction).toBe('DEBIT');
    expect(wallet.balance.toString()).toBe('40.00');
    expect(wallet.version).toBe(2n);
  });

  it('rejects a rollback that would overdraw with a distinct code', () => {
    const wallet = Wallet.create({
      id: 'wallet-1',
      playerId: 'player-1',
      currency: 'BRL',
    });
    const win = transaction({
      id: 'win-1',
      externalTransactionId: 'win-external',
      kind: 'WIN',
      money: money('20.00'),
    });
    win.markProcessed();
    const rollback = transaction({
      id: 'rollback-1',
      kind: 'ROLLBACK',
      referenceExternalTransactionId: 'win-external',
    });

    expect(() =>
      wallet.apply(rollback, {
        ledgerEntryId: 'ledger-1',
        referencedTransaction: win,
      }),
    ).toThrow(
      expect.objectContaining({ failureCode: 'REVERSAL_WOULD_OVERDRAW' }),
    );
    expect(wallet.balance.toString()).toBe('0.00');
    expect(wallet.version).toBe(1n);
  });

  it('rejects duplicate reversals by the same type', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      openingBalance: money('30.00'),
    });
    const bet = transaction({ externalTransactionId: 'bet-external' });
    bet.markProcessed();
    const previousRefund = transaction({
      id: 'previous-refund',
      externalTransactionId: 'previous-refund-external',
      kind: 'REFUND',
      referenceExternalTransactionId: 'bet-external',
    });
    const secondRefund = transaction({
      id: 'second-refund',
      externalTransactionId: 'second-refund-external',
      kind: 'REFUND',
      referenceExternalTransactionId: 'bet-external',
    });

    expect(() =>
      wallet.apply(secondRefund, {
        ledgerEntryId: 'ledger-2',
        referencedTransaction: bet,
        relatedTransactions: [previousRefund],
      }),
    ).toThrow(
      expect.objectContaining({ failureCode: 'REVERSAL_ALREADY_APPLIED' }),
    );
  });

  it('rejects currency and player/wallet mismatches', () => {
    const wallet = Wallet.create({
      id: 'wallet-1',
      playerId: 'player-1',
      currency: 'BRL',
    });

    expect(() =>
      wallet.apply(transaction({ money: money('1.00', 'USD') }), {
        ledgerEntryId: 'ledger-1',
      }),
    ).toThrow(CurrencyMismatchError);
    expect(() =>
      wallet.apply(transaction({ playerId: 'another-player' }), {
        ledgerEntryId: 'ledger-1',
      }),
    ).toThrow(
      expect.objectContaining({ failureCode: 'WALLET_PLAYER_MISMATCH' }),
    );
  });

  it('does not allow provider application of OPENING transactions', () => {
    const wallet = Wallet.create({
      id: 'wallet-1',
      playerId: 'player-1',
      currency: 'BRL',
    });
    const opening = WagerTransaction.open({
      id: 'opening-1',
      playerId: 'player-1',
      walletId: 'wallet-1',
      money: money('10.00'),
    });

    expect(() => wallet.apply(opening, { ledgerEntryId: 'ledger-1' })).toThrow(
      DomainError,
    );
    expect(wallet.balance.toString()).toBe('0.00');
    expect(wallet.version).toBe(1n);
  });

  it('rejects applying transactions that are already terminal', () => {
    const wallet = Wallet.create({
      id: 'wallet-1',
      playerId: 'player-1',
      currency: 'BRL',
    });
    const processedBet = transaction();
    processedBet.markProcessed();

    expect(() =>
      wallet.apply(processedBet, { ledgerEntryId: 'ledger-1' }),
    ).toThrow(DomainError);
    expect(wallet.version).toBe(1n);
  });

  it('rejects negative opening balances', () => {
    expect(() =>
      Wallet.open({
        id: 'wallet-1',
        playerId: 'player-1',
        openingBalance: money('1.00').negate(),
      }),
    ).toThrow(DomainError);
  });
});

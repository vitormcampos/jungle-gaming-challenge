import { DomainError, InvalidTransactionStateError } from '../domain-error.js';
import { Money } from '../value-objects/money.js';
import { WagerTransaction } from './wager-transaction.entity.js';
import type { WagerTransactionCreateProps } from './wager-transaction.types.js';

const money = (amount: string, currency = 'BRL') =>
  Money.from({ amount, currency });

function createTransaction(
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
    money: money('25.00'),
    ...overrides,
  });
}

describe('WagerTransaction', () => {
  it('starts provider transactions as PENDING and reports their behavior', () => {
    const bet = createTransaction();
    const loss = createTransaction({ kind: 'LOSS' });
    const refund = createTransaction({
      kind: 'REFUND',
      referenceExternalTransactionId: 'bet-external',
    });
    const win = createTransaction({ kind: 'WIN' });

    expect(bet.status).toBe('PENDING');
    expect(bet.isTerminal()).toBe(false);
    expect(bet.affectsBalance()).toBe(true);
    expect(loss.affectsBalance()).toBe(false);
    expect(refund.requiresReference()).toBe(true);
    expect(win.requiresReference()).toBe(false);
  });

  it('creates OPENING only through the internal factory and supports zero opening', () => {
    const opening = WagerTransaction.open({
      id: 'opening-1',
      playerId: 'player-1',
      walletId: 'wallet-1',
      money: Money.zero('BRL'),
    });

    expect(opening.kind).toBe('OPENING');
    expect(opening.status).toBe('PENDING');
    expect(opening.affectsBalance()).toBe(false);
    expect(() =>
      WagerTransaction.create({
        id: 'external-opening',
        providerId: 'provider-1',
        externalTransactionId: 'external-opening',
        playerId: 'player-1',
        walletId: 'wallet-1',
        roundId: 'round-1',
        gameId: 'game-1',
        kind: 'BET',
        money: Money.zero('BRL'),
      }),
    ).toThrow(DomainError);
    expect(() =>
      WagerTransaction.create({
        id: 'external-opening',
        providerId: 'provider-1',
        externalTransactionId: 'external-opening',
        playerId: 'player-1',
        walletId: 'wallet-1',
        roundId: 'round-1',
        gameId: 'game-1',
        kind: 'OPENING',
        money: money('10.00'),
      } as unknown as WagerTransactionCreateProps),
    ).toThrow(DomainError);
  });

  it('requires a reference for REFUND and ROLLBACK while allowing optional WIN references', () => {
    expect(() => createTransaction({ kind: 'REFUND' })).toThrow(DomainError);
    expect(() => createTransaction({ kind: 'ROLLBACK' })).toThrow(DomainError);
    expect(() =>
      createTransaction({
        kind: 'BET',
        referenceExternalTransactionId: 'unexpected-reference',
      }),
    ).toThrow(DomainError);
    expect(
      createTransaction({
        kind: 'WIN',
        referenceExternalTransactionId: 'bet-external',
      }).referenceExternalTransactionId,
    ).toBe('bet-external');
  });

  it('allows PENDING to PENDING_REFERENCE and then to a terminal state', () => {
    const transaction = createTransaction({
      kind: 'REFUND',
      referenceExternalTransactionId: 'bet-external',
    });
    transaction.markPendingReference();
    expect(transaction.status).toBe('PENDING_REFERENCE');
    transaction.markProcessed();
    expect(transaction.status).toBe('PROCESSED');
    expect(transaction.isTerminal()).toBe(true);
    expect(() => transaction.markRejected('INVALID_REFERENCE')).toThrow(
      InvalidTransactionStateError,
    );
  });

  it.each([
    [
      'PROCESSED',
      (transaction: WagerTransaction) => transaction.markProcessed(),
    ],
    [
      'REJECTED',
      (transaction: WagerTransaction) =>
        transaction.markRejected('INSUFFICIENT_FUNDS'),
    ],
    [
      'FAILED',
      (transaction: WagerTransaction) =>
        transaction.markFailed('PROCESSING_FAILED'),
    ],
  ] as const)('allows PENDING to %s', (_status, transition) => {
    const transaction = createTransaction();
    transition(transaction);
    expect(transaction.status).toBe(_status);
    expect(transaction.isTerminal()).toBe(true);
  });

  it.each([
    [
      'REJECTED',
      (transaction: WagerTransaction) =>
        transaction.markRejected('REFERENCE_NOT_FOUND'),
    ],
    [
      'FAILED',
      (transaction: WagerTransaction) =>
        transaction.markFailed('PROCESSING_FAILED'),
    ],
  ] as const)('allows PENDING_REFERENCE to %s', (_status, transition) => {
    const transaction = createTransaction({
      kind: 'REFUND',
      referenceExternalTransactionId: 'bet-external',
    });
    transaction.markPendingReference();
    transition(transaction);
    expect(transaction.status).toBe(_status);
  });

  it('only allows reversals with a reference to become PENDING_REFERENCE', () => {
    const bet = createTransaction();

    expect(() => bet.markPendingReference()).toThrow(
      expect.objectContaining({ failureCode: 'INVALID_REFERENCE' }),
    );
    expect(() =>
      WagerTransaction.rehydrate({
        id: 'persisted-bet',
        providerId: 'provider-1',
        externalTransactionId: 'external-1',
        playerId: 'player-1',
        walletId: 'wallet-1',
        roundId: 'round-1',
        gameId: 'game-1',
        kind: 'BET',
        money: money('25.00'),
        status: 'PENDING_REFERENCE',
      }),
    ).toThrow(DomainError);
  });

  it.each([
    [
      'PROCESSED',
      (transaction: WagerTransaction) => transaction.markProcessed(),
    ],
    [
      'REJECTED',
      (transaction: WagerTransaction) =>
        transaction.markRejected('INSUFFICIENT_FUNDS'),
    ],
    [
      'FAILED',
      (transaction: WagerTransaction) =>
        transaction.markFailed('PROCESSING_FAILED'),
    ],
  ] as const)(
    'rejects transitions from terminal state %s',
    (_status, transition) => {
      const transaction = createTransaction();
      transition(transaction);
      expect(() => transaction.markProcessed()).toThrow(
        InvalidTransactionStateError,
      );
      expect(() => transaction.markPendingReference()).toThrow(
        InvalidTransactionStateError,
      );
    },
  );

  it('does not allow a second PENDING_REFERENCE transition', () => {
    const transaction = createTransaction({
      kind: 'ROLLBACK',
      referenceExternalTransactionId: 'bet-external',
    });
    transaction.markPendingReference();
    expect(() => transaction.markPendingReference()).toThrow(
      InvalidTransactionStateError,
    );
  });

  it('rehydrates persisted terminal state without replaying transitions', () => {
    const transaction = WagerTransaction.rehydrate({
      id: 'persisted-1',
      providerId: 'provider-1',
      externalTransactionId: 'external-1',
      playerId: 'player-1',
      walletId: 'wallet-1',
      roundId: 'round-1',
      gameId: 'game-1',
      kind: 'BET',
      money: money('25.00'),
      status: 'REJECTED',
      failureCode: 'INSUFFICIENT_FUNDS',
    });

    expect(transaction.status).toBe('REJECTED');
    expect(transaction.failureCode).toBe('INSUFFICIENT_FUNDS');
    expect(() => transaction.markProcessed()).toThrow(
      InvalidTransactionStateError,
    );
  });

  it('rehydrates a legacy reversal without applying current creation rules', () => {
    const legacy = {
      id: 'legacy-refund',
      providerId: 'provider-1',
      externalTransactionId: 'external-1',
      playerId: 'player-1',
      walletId: 'wallet-1',
      roundId: 'round-1',
      gameId: 'game-1',
      kind: 'REFUND',
      money: Money.zero('BRL'),
    } as const;

    expect(() => WagerTransaction.create(legacy)).toThrow(DomainError);
    const transaction = WagerTransaction.rehydrate({
      ...legacy,
      status: 'PROCESSED',
    });
    expect(transaction.status).toBe('PROCESSED');
    expect(transaction.money.isZero()).toBe(true);
    expect(transaction.referenceExternalTransactionId).toBeUndefined();
    expect(() =>
      WagerTransaction.rehydrate({ ...legacy, status: 'REJECTED' }),
    ).toThrow(DomainError);
  });

  it('validates WIN references to processed BETs without requiring equal amounts', () => {
    const bet = createTransaction({
      id: 'bet-1',
      externalTransactionId: 'bet-external',
      money: money('10.00'),
    });
    bet.markProcessed();
    const win = createTransaction({
      id: 'win-1',
      externalTransactionId: 'win-external',
      kind: 'WIN',
      money: money('50.00'),
      referenceExternalTransactionId: 'bet-external',
    });

    expect(() => win.validateReference(bet)).not.toThrow();
  });

  it('rejects reference provider, player, wallet, currency and type mismatches', () => {
    const refund = createTransaction({
      id: 'refund-1',
      kind: 'REFUND',
      referenceExternalTransactionId: 'bet-external',
    });
    const makeProcessedBet = (
      overrides: Parameters<typeof createTransaction>[0] = {},
    ) => {
      const bet = createTransaction({
        id: 'bet-1',
        externalTransactionId: 'bet-external',
        ...overrides,
      });
      bet.markProcessed();
      return bet;
    };

    const mismatchCases = [
      [makeProcessedBet({ providerId: 'provider-2' }), 'INVALID_REFERENCE'],
      [makeProcessedBet({ playerId: 'player-2' }), 'WALLET_PLAYER_MISMATCH'],
      [makeProcessedBet({ walletId: 'wallet-2' }), 'WALLET_PLAYER_MISMATCH'],
      [makeProcessedBet({ money: money('20.00', 'USD') }), 'CURRENCY_MISMATCH'],
      [
        (() => {
          const win = createTransaction({
            id: 'win-1',
            externalTransactionId: 'bet-external',
            kind: 'WIN',
          });
          win.markProcessed();
          return win;
        })(),
        'INVALID_REFERENCE',
      ],
    ] as const;

    for (const [reference, failureCode] of mismatchCases) {
      expect(() => refund.validateReference(reference)).toThrow(
        expect.objectContaining({ failureCode }),
      );
    }
  });

  it('rejects reversals whose amount differs from the reference', () => {
    const bet = createTransaction({
      id: 'bet-1',
      externalTransactionId: 'bet-external',
      money: money('25.00'),
    });
    bet.markProcessed();
    const refund = createTransaction({
      id: 'refund-1',
      kind: 'REFUND',
      money: money('24.99'),
      referenceExternalTransactionId: 'bet-external',
    });

    expect(() => refund.validateReference(bet)).toThrow(
      expect.objectContaining({ failureCode: 'REVERSAL_AMOUNT_MISMATCH' }),
    );
  });

  it('rejects a reference from a different round or an unprocessed transaction', () => {
    const bet = createTransaction({
      externalTransactionId: 'bet-external',
      roundId: 'another-round',
    });
    bet.markProcessed();
    const refund = createTransaction({
      kind: 'REFUND',
      referenceExternalTransactionId: 'bet-external',
    });
    const pendingBet = createTransaction({
      id: 'pending-bet',
      externalTransactionId: 'pending-bet-external',
    });
    const pendingRefund = createTransaction({
      id: 'pending-refund',
      kind: 'REFUND',
      referenceExternalTransactionId: 'pending-bet-external',
    });

    expect(() => refund.validateReference(bet)).toThrow(
      expect.objectContaining({ failureCode: 'INVALID_REFERENCE' }),
    );
    expect(() => pendingRefund.validateReference(pendingBet)).toThrow(
      expect.objectContaining({ failureCode: 'INVALID_REFERENCE' }),
    );
  });
});

import { DomainError } from '../domain-error.js';
import { WagerTransaction } from '../entities/wager-transaction.entity.js';
import { Wallet } from '../entities/wallet.entity.js';
import { Money } from '../value-objects/money.js';
import {
  WalletBalanceChanged,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
} from './integration-event.js';

const eventMetadata = {
  eventId: 'event-1',
  aggregateId: 'wallet-1',
  correlationId: 'correlation-1',
  causationId: 'cause-1',
  occurredAt: new Date('2026-01-02T03:04:05.000Z'),
};

function createBet(): WagerTransaction {
  return WagerTransaction.create({
    id: 'transaction-1',
    providerId: 'provider-1',
    externalTransactionId: 'external-1',
    playerId: 'player-1',
    walletId: 'wallet-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind: 'BET',
    money: Money.from({ amount: '25.00', currency: 'BRL' }),
  });
}

describe('Integration events', () => {
  it('serializes processed events with a versioned envelope and Money strings', () => {
    const transaction = createBet();
    transaction.markProcessed();
    const event = new WagerTransactionProcessed(eventMetadata, transaction);
    const serialized = JSON.parse(JSON.stringify(event));

    expect(serialized).toEqual({
      ...eventMetadata,
      eventType: 'WagerTransactionProcessed',
      version: 1,
      occurredAt: '2026-01-02T03:04:05.000Z',
      payload: {
        transactionId: 'transaction-1',
        providerId: 'provider-1',
        externalTransactionId: 'external-1',
        playerId: 'player-1',
        walletId: 'wallet-1',
        roundId: 'round-1',
        gameId: 'game-1',
        kind: 'BET',
        money: { amount: '25.00', currency: 'BRL' },
      },
    });
    expect(event.payload.money).not.toBeInstanceOf(Money);
    expect(Object.isFrozen(event)).toBe(true);
  });

  it('serializes rejected events with a stable failure code', () => {
    const transaction = createBet();
    transaction.markRejected('INSUFFICIENT_FUNDS');
    const event = new WagerTransactionRejected(eventMetadata, transaction);

    expect(event.toJSON().payload.failureCode).toBe('INSUFFICIENT_FUNDS');
    expect(event.eventType).toBe('WagerTransactionRejected');
    expect(event.version).toBe(1);
  });

  it('serializes pending-reference events with the reference identifier', () => {
    const transaction = WagerTransaction.create({
      id: 'refund-1',
      providerId: 'provider-1',
      externalTransactionId: 'refund-external',
      playerId: 'player-1',
      walletId: 'wallet-1',
      roundId: 'round-1',
      gameId: 'game-1',
      kind: 'REFUND',
      money: Money.from({ amount: '25.00', currency: 'BRL' }),
      referenceExternalTransactionId: 'bet-external',
    });
    transaction.markPendingReference();
    const event = new WagerTransactionPendingReference(
      eventMetadata,
      transaction,
    );

    expect(event.toJSON().payload.referenceExternalTransactionId).toBe(
      'bet-external',
    );
    expect(event.eventType).toBe('WagerTransactionPendingReference');
    expect(event.version).toBe(1);
  });

  it('serializes balance changes without converting Money to a number', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      openingBalance: Money.from({ amount: '90.10', currency: 'BRL' }),
    });
    const event = new WalletBalanceChanged(eventMetadata, wallet);

    expect(event.toJSON().payload).toEqual({
      walletId: 'wallet-1',
      playerId: 'player-1',
      balance: { amount: '90.10', currency: 'BRL' },
      version: '1',
    });
    expect(JSON.stringify(event)).toContain('"amount":"90.10"');
    expect(event.version).toBe(1);
  });

  it('rejects event construction for the wrong transaction state', () => {
    expect(
      () => new WagerTransactionProcessed(eventMetadata, createBet()),
    ).toThrow(DomainError);
  });
});

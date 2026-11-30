import type { EntityManager, InferEntity } from '@mikro-orm/postgresql';
import { WagerTransaction } from '../../domain/entities/wager-transaction.entity.js';
import type { WalletLedgerEntry } from '../../domain/entities/wallet-ledger-entry.entity.js';
import type { IntegrationEvent } from '../../domain/events/integration-event.js';
import { Money } from '../../domain/value-objects/money.js';
import { LedgerRecord } from './entities/ledger-record.entity.js';
import { OutboxRecord } from './entities/outbox-record.entity.js';
import type { WagerRecord } from './entities/wager-record.entity.js';

export function restoreWager(
  row: InferEntity<typeof WagerRecord>,
): WagerTransaction {
  return WagerTransaction.rehydrate({
    ...row,
    providerId: row.providerId ?? undefined,
    externalTransactionId: row.externalTransactionId ?? undefined,
    roundId: row.roundId ?? undefined,
    gameId: row.gameId ?? undefined,
    failureCode: row.failureCode ?? undefined,
    referenceExternalTransactionId:
      row.referenceExternalTransactionId ?? undefined,
    money: Money.from({ amount: row.amount, currency: row.currency }),
  });
}

export function recordLedger(
  em: EntityManager,
  entry: WalletLedgerEntry,
  now: Date,
): void {
  em.create(LedgerRecord, {
    id: entry.id,
    walletId: entry.walletId,
    transactionId: entry.transactionId,
    direction: entry.direction,
    currency: entry.amount.currency,
    amount: entry.amount.toString(),
    balanceBefore: entry.balanceBefore.toString(),
    balanceAfter: entry.balanceAfter.toString(),
    createdAt: now,
  });
}

export function recordEvent(
  em: EntityManager,
  event: IntegrationEvent<string, object>,
  now: Date,
): void {
  em.create(OutboxRecord, {
    eventId: event.eventId,
    aggregateId: event.aggregateId,
    eventType: event.eventType,
    version: event.version,
    payload: event.toJSON(),
    createdAt: now,
    availableAt: now,
  });
}

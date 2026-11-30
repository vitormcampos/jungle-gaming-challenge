import type { InferEntity } from '@mikro-orm/postgresql';
import { WagerTransaction } from '../../domain/entities/wager-transaction.entity.js';
import { Money } from '../../domain/value-objects/money.js';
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

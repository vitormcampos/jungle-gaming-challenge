import { DomainError } from '../domain-error.js';
import type { WagerTransaction } from '../entities/wager-transaction.entity.js';
import type { Wallet } from '../entities/wallet.entity.js';
import type { WalletLedgerEntry } from '../entities/wallet-ledger-entry.entity.js';
import { safeInteger } from '../safe-integer.js';
import type {
  IntegrationEventEnvelope,
  IntegrationEventMetadata,
  WalletBalanceChangedPayload,
  WagerTransactionEventPayload,
  WagerTransactionPendingReferencePayload,
  WagerTransactionRejectedPayload,
  WagerTransactionFailedPayload,
} from './integration-event.types.js';

export abstract class IntegrationEvent<
  TEventType extends string,
  TPayload extends object,
> {
  abstract readonly eventType: TEventType;
  readonly version = 1 as const;
  readonly eventId: string;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly occurredAt: string;
  readonly data: Readonly<TPayload>;

  protected constructor(metadata: IntegrationEventMetadata, payload: TPayload) {
    this.assertMetadata(metadata);
    this.eventId = metadata.eventId;
    this.aggregateId = metadata.aggregateId;
    this.correlationId = metadata.correlationId;
    this.causationId = metadata.causationId;
    this.occurredAt = metadata.occurredAt.toISOString();
    this.data = Object.freeze(payload);
  }

  toJSON(): IntegrationEventEnvelope<TEventType, Readonly<TPayload>> {
    return {
      eventId: this.eventId,
      eventType: this.eventType,
      version: this.version,
      aggregateId: this.aggregateId,
      correlationId: this.correlationId,
      causationId: this.causationId,
      occurredAt: this.occurredAt,
      data: this.data,
    };
  }

  protected seal(): void {
    Object.freeze(this);
  }

  private assertMetadata(metadata: IntegrationEventMetadata): void {
    if (
      !metadata.eventId?.trim() ||
      !metadata.aggregateId?.trim() ||
      !metadata.correlationId?.trim() ||
      (metadata.causationId !== undefined && !metadata.causationId.trim()) ||
      !(metadata.occurredAt instanceof Date) ||
      Number.isNaN(metadata.occurredAt.getTime())
    ) {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'Event metadata is invalid',
      );
    }
  }
}

function transactionPayload(
  transaction: WagerTransaction,
): WagerTransactionEventPayload {
  return {
    transactionId: transaction.id,
    providerId: transaction.providerId,
    externalTransactionId: transaction.externalTransactionId,
    playerId: transaction.playerId,
    walletId: transaction.walletId,
    roundId: transaction.roundId,
    gameId: transaction.gameId,
    kind: transaction.kind,
    money: Object.freeze(transaction.money.toJSON()),
    referenceExternalTransactionId: transaction.referenceExternalTransactionId,
  };
}

export class WagerTransactionProcessed extends IntegrationEvent<
  'WagerTransactionProcessed',
  WagerTransactionEventPayload
> {
  readonly eventType = 'WagerTransactionProcessed';

  constructor(
    metadata: IntegrationEventMetadata,
    transaction: WagerTransaction,
  ) {
    if (transaction.status !== 'PROCESSED') {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'Processed event requires a processed transaction',
      );
    }
    super(metadata, transactionPayload(transaction));
    this.seal();
  }
}

export class WagerTransactionRejected extends IntegrationEvent<
  'WagerTransactionRejected',
  WagerTransactionRejectedPayload
> {
  readonly eventType = 'WagerTransactionRejected';

  constructor(
    metadata: IntegrationEventMetadata,
    transaction: WagerTransaction,
  ) {
    if (transaction.status !== 'REJECTED' || !transaction.failureCode) {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'Rejected event requires a rejected transaction and failure code',
      );
    }
    super(metadata, {
      ...transactionPayload(transaction),
      failureCode: transaction.failureCode,
    });
    this.seal();
  }
}

export class WagerTransactionFailed extends IntegrationEvent<
  'WagerTransactionFailed',
  WagerTransactionFailedPayload
> {
  readonly eventType = 'WagerTransactionFailed';

  constructor(
    metadata: IntegrationEventMetadata,
    transaction: WagerTransaction,
  ) {
    if (transaction.status !== 'FAILED' || !transaction.failureCode)
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'Failed event requires a failed transaction and failure code',
      );
    super(metadata, {
      ...transactionPayload(transaction),
      failureCode: transaction.failureCode,
    });
    this.seal();
  }
}

export class WalletBalanceChanged extends IntegrationEvent<
  'WalletBalanceChanged',
  WalletBalanceChangedPayload
> {
  readonly eventType = 'WalletBalanceChanged';

  constructor(
    metadata: IntegrationEventMetadata,
    wallet: Wallet,
    entry: WalletLedgerEntry,
  ) {
    if (
      entry.walletId !== wallet.id ||
      !entry.balanceAfter.equals(wallet.balance)
    )
      throw new DomainError(
        'INVALID_LEDGER_ENTRY',
        'Balance event must match its wallet and ledger entry',
      );
    super(metadata, {
      walletId: wallet.id,
      transactionId: entry.transactionId,
      direction: entry.direction,
      money: Object.freeze(entry.amount.toJSON()),
      balanceBefore: Object.freeze(entry.balanceBefore.toJSON()),
      balanceAfter: Object.freeze(entry.balanceAfter.toJSON()),
      walletVersion: safeInteger(wallet.version),
    });
    this.seal();
  }
}

export class WagerTransactionPendingReference extends IntegrationEvent<
  'WagerTransactionPendingReference',
  WagerTransactionPendingReferencePayload
> {
  readonly eventType = 'WagerTransactionPendingReference';

  constructor(
    metadata: IntegrationEventMetadata,
    transaction: WagerTransaction,
  ) {
    if (
      transaction.status !== 'PENDING_REFERENCE' ||
      !transaction.referenceExternalTransactionId
    ) {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'Pending-reference event requires a pending transaction with a reference',
      );
    }
    super(metadata, {
      ...transactionPayload(transaction),
      referenceExternalTransactionId:
        transaction.referenceExternalTransactionId,
    });
    this.seal();
  }
}

import type { WagerFailureCode } from '../domain-error.types.js';
import type { WagerTransactionKind } from '../entities/wager-transaction.types.js';
import type { LedgerDirection } from '../entities/wallet-ledger-entry.types.js';
import type { MoneyProps } from '../value-objects/money.types.js';

export interface IntegrationEventMetadata {
  readonly eventId: string;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly occurredAt: Date;
}

export interface IntegrationEventEnvelope<TEventType extends string, TPayload> {
  readonly eventId: string;
  readonly eventType: TEventType;
  readonly version: 1;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly occurredAt: string;
  readonly data: TPayload;
}

export interface WagerTransactionEventPayload {
  readonly transactionId: string;
  readonly providerId?: string;
  readonly externalTransactionId?: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId?: string;
  readonly gameId?: string;
  readonly kind: WagerTransactionKind;
  readonly money: MoneyProps;
  readonly referenceExternalTransactionId?: string;
}

export interface WagerTransactionRejectedPayload extends WagerTransactionEventPayload {
  readonly failureCode: WagerFailureCode;
}

export interface WagerTransactionFailedPayload extends WagerTransactionEventPayload {
  readonly failureCode: WagerFailureCode;
}

export interface WalletBalanceChangedPayload {
  readonly walletId: string;
  readonly transactionId: string;
  readonly direction: LedgerDirection;
  readonly money: MoneyProps;
  readonly balanceBefore: MoneyProps;
  readonly balanceAfter: MoneyProps;
  readonly walletVersion: number;
}

export interface WagerTransactionPendingReferencePayload extends WagerTransactionEventPayload {
  readonly referenceExternalTransactionId: string;
}

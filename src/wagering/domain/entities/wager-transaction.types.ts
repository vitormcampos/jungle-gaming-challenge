import type { WagerFailureCode } from '../domain-error.types.js';
import type { Money } from '../value-objects/money.js';

export const WagerTransactionKind = {
  OPENING: 'OPENING',
  BET: 'BET',
  WIN: 'WIN',
  LOSS: 'LOSS',
  REFUND: 'REFUND',
  ROLLBACK: 'ROLLBACK',
} as const;

export type WagerTransactionKind =
  (typeof WagerTransactionKind)[keyof typeof WagerTransactionKind];
export type ProviderWagerTransactionKind = Exclude<
  WagerTransactionKind,
  'OPENING'
>;

export const WagerTransactionStatus = {
  PENDING: 'PENDING',
  PENDING_REFERENCE: 'PENDING_REFERENCE',
  PROCESSED: 'PROCESSED',
  REJECTED: 'REJECTED',
  FAILED: 'FAILED',
} as const;

export type WagerTransactionStatus =
  (typeof WagerTransactionStatus)[keyof typeof WagerTransactionStatus];

export interface WagerTransactionCreateProps {
  readonly id: string;
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: ProviderWagerTransactionKind;
  readonly money: Money;
  readonly referenceExternalTransactionId?: string;
}

export interface OpeningWagerTransactionProps {
  readonly id: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly money: Money;
}

export interface WagerTransactionSnapshot {
  readonly id: string;
  readonly providerId?: string;
  readonly externalTransactionId?: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId?: string;
  readonly gameId?: string;
  readonly kind: WagerTransactionKind;
  readonly money: Money;
  readonly referenceExternalTransactionId?: string;
  readonly status: WagerTransactionStatus;
  readonly failureCode?: WagerFailureCode;
}

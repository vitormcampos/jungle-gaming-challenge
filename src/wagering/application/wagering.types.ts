import type { WagerFailureCode } from '../domain/domain-error.types.js';
import type {
  ProviderWagerTransactionKind,
  WagerTransactionStatus,
} from '../domain/entities/wager-transaction.types.js';
import type { MoneyProps } from '../domain/value-objects/money.types.js';

export interface CommandContext {
  readonly correlationId?: string;
  readonly causationId?: string;
}

export interface CreateWalletCommand extends CommandContext {
  readonly playerId: string;
  readonly openingBalance: MoneyProps;
}

export interface ProcessWagerCommand extends CommandContext {
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly idempotencyKey: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: ProviderWagerTransactionKind;
  readonly money: MoneyProps;
  readonly referenceExternalTransactionId?: string;
}

export interface WalletResult {
  readonly walletId: string;
  readonly playerId: string;
  readonly balance: MoneyProps;
  readonly version: string;
}

export interface WagerSnapshot {
  readonly transactionId: string;
  readonly walletId: string;
  readonly status: WagerTransactionStatus;
  readonly balance: MoneyProps | null;
  readonly failureCode?: WagerFailureCode;
}

export interface WagerResult extends WagerSnapshot {
  readonly idempotentReplay: boolean;
}

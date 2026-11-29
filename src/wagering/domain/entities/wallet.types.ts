import type { Money } from '../value-objects/money.js';
import type { WagerTransaction } from './wager-transaction.entity.js';

export interface WalletCreateProps {
  readonly id: string;
  readonly playerId: string;
  readonly currency: string;
}

export interface WalletOpenProps {
  readonly id: string;
  readonly playerId: string;
  readonly openingBalance: Money;
}

export interface WalletSnapshot {
  readonly id: string;
  readonly playerId: string;
  readonly currency: string;
  readonly balance: Money;
  readonly version: bigint;
}

export interface ApplyWagerTransactionOptions {
  readonly ledgerEntryId?: string;
  readonly referencedTransaction?: WagerTransaction;
  readonly relatedTransactions?: readonly WagerTransaction[];
}

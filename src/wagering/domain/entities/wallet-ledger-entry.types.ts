import type { Money } from '../value-objects/money.js';
import type { WagerTransaction } from './wager-transaction.entity.js';

export const LedgerDirection = {
  CREDIT: 'CREDIT',
  DEBIT: 'DEBIT',
} as const;

export type LedgerDirection =
  (typeof LedgerDirection)[keyof typeof LedgerDirection];

export interface WalletLedgerEntryProps {
  readonly id: string;
  readonly walletId: string;
  readonly transactionId: string;
  readonly direction: LedgerDirection;
  readonly amount: Money;
  readonly balanceBefore: Money;
  readonly balanceAfter: Money;
}

export interface OpeningLedgerEntryProps {
  readonly id: string;
  readonly walletId: string;
  readonly transaction: WagerTransaction;
  readonly balanceAfter: Money;
}

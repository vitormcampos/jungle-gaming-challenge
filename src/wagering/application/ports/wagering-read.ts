import type { WagerFailureCode } from '../../domain/domain-error.types.js';
import type {
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../domain/entities/wager-transaction.types.js';
import type { MoneyProps } from '../../domain/value-objects/money.types.js';
import type { WalletResult } from '../wagering.types.js';

export type TransactionLookup =
  { id: string } | { providerId: string; externalTransactionId: string };
export interface LedgerCursor {
  id: string;
  createdAt: Date;
}
export interface TransactionView {
  transactionId: string;
  walletId: string;
  providerId: string | null;
  externalTransactionId: string | null;
  kind: WagerTransactionKind;
  status: WagerTransactionStatus;
  money: MoneyProps;
  failureCode: WagerFailureCode | null;
  createdAt: Date;
  updatedAt: Date;
}
export interface LedgerPage {
  items: (LedgerCursor & {
    transactionId: string;
    direction: 'CREDIT' | 'DEBIT';
    money: MoneyProps;
    balanceBefore: MoneyProps;
    balanceAfter: MoneyProps;
  })[];
  next?: LedgerCursor;
}
export interface ReconciliationView {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  entryCount: string;
}
export abstract class WageringRead {
  abstract wallet(id: string): Promise<WalletResult>;
  abstract transaction(filter: TransactionLookup): Promise<TransactionView>;
  abstract ledger(
    walletId: string,
    limit: number,
    after?: LedgerCursor,
  ): Promise<LedgerPage>;
  abstract reconcile(walletId: string): Promise<ReconciliationView>;
}

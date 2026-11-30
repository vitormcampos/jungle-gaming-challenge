import type { Wallet } from '../../domain/entities/wallet.entity.js';
import type { WagerTransaction } from '../../domain/entities/wager-transaction.entity.js';
import type { WalletLedgerEntry } from '../../domain/entities/wallet-ledger-entry.entity.js';
import type { IntegrationEvent } from '../../domain/events/integration-event.js';
import type { WagerSnapshot } from '../wagering.types.js';
import type { WagerTransactionKind } from '../../domain/entities/wager-transaction.types.js';

export interface StoredWager {
  readonly wager: WagerTransaction;
  readonly payloadHash: string | null;
  readonly responseSnapshot: WagerSnapshot | null;
  readonly referenceTransactionId: string | null;
  readonly referenceAttempts: number;
  readonly referenceExpiresAt: Date | null;
}

export interface WagerWrite {
  wager: WagerTransaction;
  now: Date;
  payloadHash?: string;
  responseSnapshot?: WagerSnapshot;
  referenceTransactionId?: string;
  referenceNextAttemptAt?: Date;
  referenceExpiresAt?: Date;
}

export interface PendingReferenceUpdate {
  transactionId: string;
  leaseToken: string;
  attempts: number;
  now: Date;
  referenceTransactionId: string | null;
  nextAttemptAt: Date | null;
  terminal?: WagerTransaction;
}

export interface WalletRepository {
  lock(id: string): Promise<Wallet | null>;
  insert(wallet: Wallet, now: Date): void;
  changeBalance(
    wallet: Wallet,
    entry: WalletLedgerEntry,
    now: Date,
  ): Promise<void>;
}

export interface WagerRepository {
  findByKey(providerId: string, key: string): Promise<StoredWager | null>;
  findByExternalId(
    providerId: string,
    externalId: string,
  ): Promise<StoredWager | null>;
  findActiveReversals(
    input: { providerId: string; walletId: string; kind: WagerTransactionKind },
    referenceId: string,
    excludeId?: string,
  ): Promise<WagerTransaction[]>;
  bindKey(providerId: string, key: string, transactionId: string): void;
  insert(write: WagerWrite): void;
  lockPending(
    transactionId: string,
    leaseToken: string,
    now: Date,
  ): Promise<StoredWager | null>;
  updatePending(update: PendingReferenceUpdate): Promise<void>;
}

export interface InboxRepository {
  reserve(
    consumer: string,
    messageId: string,
    hash: string,
  ): Promise<'INSERTED' | 'DUPLICATE' | 'CONFLICT'>;
}

export interface LedgerRepository {
  append(entry: WalletLedgerEntry, now: Date): void;
}

export interface OutboxRepository {
  append(event: IntegrationEvent<string, object>, now: Date): void;
}

/** All repositories belong to one transaction; none commits or flushes independently. */
export interface WageringTransaction {
  readonly wallets: WalletRepository;
  readonly wagers: WagerRepository;
  readonly inbox: InboxRepository;
  readonly ledger: LedgerRepository;
  readonly outbox: OutboxRepository;
}

export abstract class WageringPersistence {
  abstract transaction<T>(
    work: (transaction: WageringTransaction) => Promise<T>,
  ): Promise<T>;
}

import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  CurrencyMismatchError,
  InvalidTransactionStateError,
  WagerRuleError,
} from '../domain/domain-error.js';
import type { WagerTransaction } from '../domain/entities/wager-transaction.entity.js';
import type { Wallet } from '../domain/entities/wallet.entity.js';
import type { WalletLedgerEntry } from '../domain/entities/wallet-ledger-entry.entity.js';
import { WagerMetrics } from '../observability/wager-metrics.service.js';
import {
  WageringPersistence,
  type StoredWager,
  type WageringTransaction,
} from './ports/wagering-persistence.js';
import {
  nextReferenceAttemptAt,
  REFERENCE_MAX_ATTEMPTS,
} from './reference-recovery-policy.js';
import { appendWagerEvents } from './wager-events.js';
import { WageringError } from './wagering-error.js';
import { PersistenceError } from './persistence-error.js';

type RecoveryTerminal = 'PROCESSED' | 'REJECTED' | 'FAILED';
type RecoveryOutcome = 'SKIPPED' | 'PENDING_REFERENCE' | RecoveryTerminal;

@Injectable()
export class RecoverPendingReference {
  constructor(
    @Inject(WageringPersistence)
    private readonly persistence: WageringPersistence,
    @Inject(WagerMetrics) private readonly metrics: WagerMetrics,
  ) {}

  async execute(
    transactionId: string,
    leaseToken: string,
    now = new Date(),
  ): Promise<RecoveryOutcome> {
    const startedAt = performance.now();
    try {
      const persist = (recordFailure = false) =>
        this.persistence.transaction<RecoveryOutcome>(async (transaction) => {
          const stored = await transaction.wagers.lockPending(
            transactionId,
            leaseToken,
            now,
          );
          if (!stored) return 'SKIPPED';
          const wager = stored.wager;
          if (
            !wager.providerId ||
            !wager.referenceExternalTransactionId ||
            !stored.referenceExpiresAt
          )
            throw new Error('Pending wager is missing reference recovery data');
          const wallet = await transaction.wallets.lock(wager.walletId);
          if (!wallet) throw new WageringError('WALLET_NOT_FOUND');
          const attempts = stored.referenceAttempts + 1;
          if (recordFailure) {
            wager.markFailed('PROCESSING_FAILED');
            return this.finish(
              transaction,
              stored,
              wallet,
              leaseToken,
              attempts,
              now,
            );
          }
          if (
            now.getTime() >= stored.referenceExpiresAt.getTime() ||
            stored.referenceAttempts >= REFERENCE_MAX_ATTEMPTS
          ) {
            wager.markRejected('REFERENCE_NOT_FOUND');
            return this.finish(
              transaction,
              stored,
              wallet,
              leaseToken,
              attempts,
              now,
            );
          }
          const reference = (
            await transaction.wagers.findByExternalId(
              wager.providerId,
              wager.referenceExternalTransactionId,
            )
          )?.wager;
          if (!reference)
            return this.defer(
              transaction,
              stored,
              wallet,
              leaseToken,
              attempts,
              now,
            );
          try {
            wager.validateReferenceTarget(reference);
            if (!reference.isTerminal())
              return this.defer(
                transaction,
                stored,
                wallet,
                leaseToken,
                attempts,
                now,
                reference.id,
              );
            if (reference.status !== 'PROCESSED')
              throw new WagerRuleError(
                'INVALID_REFERENCE',
                'Reference transaction was not processed',
              );
            const related = await transaction.wagers.findActiveReversals(
              {
                providerId: wager.providerId,
                walletId: wager.walletId,
                kind: wager.kind,
              },
              wager.referenceExternalTransactionId,
              wager.id,
            );
            const entry = wallet.apply(wager, {
              ledgerEntryId: randomUUID(),
              referencedTransaction: reference,
              relatedTransactions: related,
            });
            return this.finish(
              transaction,
              stored,
              wallet,
              leaseToken,
              attempts,
              now,
              entry,
              reference.id,
            );
          } catch (error) {
            if (!(
              error instanceof WagerRuleError ||
              error instanceof CurrencyMismatchError
            ))
              throw error;
            wager.markRejected(
              error instanceof CurrencyMismatchError
                ? 'CURRENCY_MISMATCH'
                : error.failureCode,
            );
            return this.finish(
              transaction,
              stored,
              wallet,
              leaseToken,
              attempts,
              now,
              undefined,
              reference.id,
            );
          }
        });
      let outcome: RecoveryOutcome;
      try {
        outcome = await persist();
      } catch (error) {
        if (!(error instanceof PersistenceError) || !error.permanent)
          throw error;
        outcome = await persist(true);
      }
      if (outcome === 'PENDING_REFERENCE')
        this.metrics.recordRetry('pending_reference');
      else if (outcome !== 'SKIPPED')
        this.metrics.recordTransaction(outcome, 'reference_recovery');
      return outcome;
    } finally {
      this.metrics.observeProcessingDuration(
        'reference_recovery',
        (performance.now() - startedAt) / 1_000,
      );
    }
  }

  private async defer(
    transaction: WageringTransaction,
    stored: StoredWager,
    wallet: Wallet,
    leaseToken: string,
    attempts: number,
    now: Date,
    referenceId?: string,
  ): Promise<'PENDING_REFERENCE' | RecoveryTerminal> {
    if (attempts >= REFERENCE_MAX_ATTEMPTS) {
      stored.wager.markRejected('REFERENCE_NOT_FOUND');
      return this.finish(
        transaction,
        stored,
        wallet,
        leaseToken,
        attempts,
        now,
        undefined,
        referenceId,
      );
    }
    await transaction.wagers.updatePending({
      transactionId: stored.wager.id,
      leaseToken,
      attempts,
      now,
      referenceTransactionId: referenceId ?? stored.referenceTransactionId,
      nextAttemptAt: nextReferenceAttemptAt(now, attempts),
    });
    return 'PENDING_REFERENCE';
  }

  private async finish(
    transaction: WageringTransaction,
    stored: StoredWager,
    wallet: Wallet,
    leaseToken: string,
    attempts: number,
    now: Date,
    entry?: WalletLedgerEntry,
    referenceId?: string,
  ): Promise<RecoveryTerminal> {
    const wager: WagerTransaction = stored.wager;
    if (
      wager.status !== 'PROCESSED' &&
      wager.status !== 'REJECTED' &&
      wager.status !== 'FAILED'
    )
      throw new InvalidTransactionStateError();
    if (entry) await transaction.wallets.changeBalance(wallet, entry, now);
    await transaction.wagers.updatePending({
      transactionId: wager.id,
      leaseToken,
      attempts,
      now,
      referenceTransactionId: referenceId ?? stored.referenceTransactionId,
      nextAttemptAt: null,
      terminal: wager,
    });
    if (entry) transaction.ledger.append(entry, now);
    appendWagerEvents(
      transaction,
      { correlationId: wager.id },
      wager,
      wallet,
      now,
      entry,
    );
    return wager.status;
  }
}

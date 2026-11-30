import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  CurrencyMismatchError,
  WagerRuleError,
} from '../domain/domain-error.js';
import { WagerTransaction } from '../domain/entities/wager-transaction.entity.js';
import type { WalletLedgerEntry } from '../domain/entities/wallet-ledger-entry.entity.js';
import { Money } from '../domain/value-objects/money.js';
import { exceedsWageringMoneyLimit } from '../domain/value-objects/wagering-money-limit.js';
import { WagerMetrics } from '../observability/wager-metrics.service.js';
import {
  WageringPersistence,
  type WageringTransaction,
} from './ports/wagering-persistence.js';
import { wagerPayloadHash } from './wager-payload-hash.js';
import { WageringError } from './wagering-error.js';
import { PersistenceError } from './persistence-error.js';
import type {
  ProcessWagerCommand,
  WagerResult,
  WagerSnapshot,
} from './wagering.types.js';
import {
  REFERENCE_INITIAL_DELAY_MS,
  REFERENCE_TTL_MS,
} from './reference-recovery-policy.js';
import { appendWagerEvents } from './wager-events.js';

const CONSUMER_NAME = 'wager-transactions-v1';
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

@Injectable()
export class ProcessWagerTransaction {
  private readonly logger = new Logger(ProcessWagerTransaction.name);
  constructor(
    @Inject(WageringPersistence)
    private readonly persistence: WageringPersistence,
    @Inject(WagerMetrics) private readonly metrics: WagerMetrics,
  ) {}

  execute(command: ProcessWagerCommand): Promise<WagerResult>;
  execute(
    command: ProcessWagerCommand,
    messageId: string,
  ): Promise<WagerResult | null>;
  async execute(
    command: ProcessWagerCommand,
    messageId?: string,
  ): Promise<WagerResult | null> {
    if (!command.idempotencyKey?.trim() || !UUID.test(command.walletId))
      throw new WageringError('INVALID_COMMAND');
    const money = Money.from(command.money);
    if (exceedsWageringMoneyLimit(money))
      throw new WageringError('AMOUNT_OUT_OF_RANGE');
    const input = {
      ...command,
      walletId: command.walletId.toLowerCase(),
      money: money.toJSON(),
    };
    const payloadHash = wagerPayloadHash(input);
    const id = randomUUID();
    const source = messageId === undefined ? 'http' : 'sqs';
    const startedAt = performance.now();
    try {
      const persist = (recordFailure = false) =>
        this.persistence.transaction(async (transaction) => {
          const wager = WagerTransaction.create({ ...input, id, money });
          if (messageId !== undefined) {
            const inboxHash = createHash('sha256')
              .update(JSON.stringify([payloadHash, input.idempotencyKey]))
              .digest('hex');
            const reservation = await transaction.inbox.reserve(
              CONSUMER_NAME,
              messageId,
              inboxHash,
            );
            if (reservation === 'CONFLICT')
              throw new WageringError('INBOX_PAYLOAD_CONFLICT');
            if (reservation === 'DUPLICATE') return null;
          }
          const replay = await this.findReplay(transaction, input, payloadHash);
          if (replay) return replay;
          const wallet = await transaction.wallets.lock(wager.walletId);
          if (!wallet) throw new WageringError('WALLET_NOT_FOUND');
          // A competing submission may have committed while we waited for the wallet.
          const replayAfterLock = await this.findReplay(
            transaction,
            input,
            payloadHash,
          );
          if (replayAfterLock) return replayAfterLock;
          const now = new Date();
          let reference: WagerTransaction | undefined;
          let entry: WalletLedgerEntry | undefined;
          try {
            if (recordFailure) wager.markFailed('PROCESSING_FAILED');
            else {
              if (wager.playerId !== wallet.playerId)
                throw new WagerRuleError(
                  'WALLET_PLAYER_MISMATCH',
                  'Wallet does not belong to player',
                );
              if (wager.money.currency !== wallet.currency)
                throw new CurrencyMismatchError();
              reference = await this.findReference(transaction, wager, input);
              if (wager.requiresReference() && !reference?.isTerminal()) {
                if (reference) wager.validateReferenceTarget(reference);
                wager.markPendingReference();
              } else
                entry = wallet.apply(wager, {
                  ledgerEntryId: randomUUID(),
                  referencedTransaction: reference,
                });
            }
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
          }
          if (entry)
            await transaction.wallets.changeBalance(wallet, entry, now);
          const snapshot: WagerSnapshot = {
            transactionId: wager.id,
            walletId: wallet.id,
            status: wager.status,
            balance:
              wager.playerId === wallet.playerId
                ? wallet.balance.toJSON()
                : null,
            ...(wager.failureCode ? { failureCode: wager.failureCode } : {}),
          };
          const pending = wager.status === 'PENDING_REFERENCE';
          transaction.wagers.insert({
            wager,
            now,
            payloadHash,
            responseSnapshot: snapshot,
            referenceTransactionId: reference?.id,
            referenceNextAttemptAt: pending
              ? new Date(now.getTime() + REFERENCE_INITIAL_DELAY_MS)
              : undefined,
            referenceExpiresAt: pending
              ? new Date(now.getTime() + REFERENCE_TTL_MS)
              : undefined,
          });
          transaction.wagers.bindKey(
            input.providerId,
            input.idempotencyKey,
            wager.id,
          );
          if (entry) transaction.ledger.append(entry, now);
          appendWagerEvents(transaction, input, wager, wallet, now, entry);
          return { ...snapshot, idempotentReplay: false };
        });
      let result: WagerResult | null;
      try {
        result = await persist();
      } catch (error) {
        if (!(error instanceof PersistenceError) || !error.permanent)
          throw error;
        // The first transaction rolled back. A fresh scope rechecks Inbox/replay/lock before auditing FAILED.
        result = await persist(true);
      }
      if (result === null) this.metrics.recordDuplicate('inbox');
      else if (result.idempotentReplay)
        this.metrics.recordDuplicate('idempotency');
      else this.metrics.recordTransaction(result.status, source);
      this.logger.log('wager_transaction_result', {
        event: 'wager_transaction_result',
        correlationId: input.correlationId ?? result?.transactionId,
        messageId,
        transactionId: result?.transactionId,
        walletId: input.walletId,
        providerId: input.providerId,
        status: result?.status,
        duplicate: result === null || result?.idempotentReplay === true,
      });
      return result;
    } finally {
      this.metrics.observeProcessingDuration(
        source,
        (performance.now() - startedAt) / 1_000,
      );
    }
  }

  private async findReplay(
    transaction: WageringTransaction,
    input: ProcessWagerCommand,
    hash: string,
  ): Promise<WagerResult | undefined> {
    const keyed = await transaction.wagers.findByKey(
      input.providerId,
      input.idempotencyKey,
    );
    const existing =
      keyed ??
      (await transaction.wagers.findByExternalId(
        input.providerId,
        input.externalTransactionId,
      ));
    if (!existing) return;
    if (existing.payloadHash !== hash)
      throw new WageringError('TRANSACTION_ID_CONFLICT');
    if (!existing.responseSnapshot)
      throw new Error('Wager is missing its original response snapshot');
    if (!keyed)
      transaction.wagers.bindKey(
        input.providerId,
        input.idempotencyKey,
        existing.wager.id,
      );
    return { ...existing.responseSnapshot, idempotentReplay: true };
  }

  private async findReference(
    transaction: WageringTransaction,
    wager: WagerTransaction,
    input: ProcessWagerCommand,
  ): Promise<WagerTransaction | undefined> {
    const referenceId = wager.referenceExternalTransactionId;
    if (!referenceId) return;
    if (wager.requiresReference()) {
      const previous = await transaction.wagers.findActiveReversals(
        {
          providerId: input.providerId,
          walletId: wager.walletId,
          kind: input.kind,
        },
        referenceId,
      );
      if (previous.length)
        throw new WagerRuleError(
          'REVERSAL_ALREADY_APPLIED',
          'A reversal of this kind already exists',
        );
    }
    return (
      await transaction.wagers.findByExternalId(input.providerId, referenceId)
    )?.wager;
  }
}

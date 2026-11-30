import { createHash, randomUUID } from 'node:crypto';
import {
  EntityManager,
  LockMode,
  type InferEntity,
} from '@mikro-orm/postgresql';
import { Inject, Injectable } from '@nestjs/common';
import { postgresTransaction } from '../../../db/postgres-transaction.js';
import {
  CurrencyMismatchError,
  WagerRuleError,
} from '../domain/domain-error.js';
import { WagerTransaction } from '../domain/entities/wager-transaction.entity.js';
import { Wallet } from '../domain/entities/wallet.entity.js';
import type { WalletLedgerEntry } from '../domain/entities/wallet-ledger-entry.entity.js';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../domain/events/integration-event.js';
import { Money } from '../domain/value-objects/money.js';
import { exceedsWageringMoneyLimit } from '../domain/value-objects/wagering-money-limit.js';
import { WagerKey } from '../infrastructure/persistence/entities/wager-key.entity.js';
import { WagerRecord } from '../infrastructure/persistence/entities/wager-record.entity.js';
import { WalletRecord } from '../infrastructure/persistence/entities/wallet-record.entity.js';
import {
  recordEvent,
  recordLedger,
  restoreWager,
} from '../infrastructure/persistence/financial-records.js';
import { wagerPayloadHash } from './wager-payload-hash.js';
import { WageringError } from './wagering-error.js';
import type {
  ProcessWagerCommand,
  WagerResult,
  WagerSnapshot,
} from './wagering.types.js';

const COLLISION_CONSTRAINTS = [
  'wager_idempotency_keys_pkey',
  'wagers_provider_external_unique',
  'wagers_active_reversal_unique',
];
const CONSUMER_NAME = 'wager-transactions-v1';
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const REFERENCE_TTL_MS = 24 * 60 * 60 * 1000;

type WagerRow = InferEntity<typeof WagerRecord>;

@Injectable()
export class ProcessWagerTransaction {
  constructor(@Inject(EntityManager) private readonly em: EntityManager) {}

  execute(command: ProcessWagerCommand): Promise<WagerResult>;
  execute(
    command: ProcessWagerCommand,
    messageId: string,
  ): Promise<WagerResult | null>;
  async execute(
    command: ProcessWagerCommand,
    messageId?: string,
  ): Promise<WagerResult | null> {
    if (!command.idempotencyKey?.trim() || !UUID.test(command.walletId)) {
      throw new WageringError('INVALID_COMMAND');
    }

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

    return postgresTransaction(
      this.em,
      async (em) => {
        const wager = WagerTransaction.create({ ...input, id, money });

        if (messageId !== undefined) {
          const inboxHash = createHash('sha256')
            .update(JSON.stringify([payloadHash, input.idempotencyKey]))
            .digest('hex');

          const inserted = await em.execute<{ message_id: string }[]>(
            `
            INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
            VALUES (?, ?, ?, now(), now()) ON CONFLICT (consumer_name, message_id) DO NOTHING
            RETURNING message_id
          `,
            [CONSUMER_NAME, messageId, inboxHash],
          );

          if (!inserted.length) {
            const [existing] = await em.execute<{ payload_hash: string }[]>(
              'SELECT payload_hash FROM inbox_messages WHERE consumer_name = ? AND message_id = ?',
              [CONSUMER_NAME, messageId],
            );
            if (existing?.payload_hash !== inboxHash)
              throw new WageringError('INBOX_PAYLOAD_CONFLICT');
            return null;
          }
        }

        const replay = await this.findReplay(em, input, payloadHash);
        if (replay) return replay;

        const row = await em.findOne(WalletRecord, wager.walletId, {
          lockMode: LockMode.PESSIMISTIC_WRITE,
        });
        if (!row) throw new WageringError('WALLET_NOT_FOUND');

        // A competing submission may have committed while we waited for the wallet.
        const replayAfterLock = await this.findReplay(em, input, payloadHash);
        if (replayAfterLock) return replayAfterLock;

        const wallet = Wallet.rehydrate({
          ...row,
          balance: Money.from({ amount: row.balance, currency: row.currency }),
        });
        const now = new Date();
        let reference: WagerRow | null = null;
        let entry: WalletLedgerEntry | undefined;

        try {
          if (wager.playerId !== wallet.playerId)
            throw new WagerRuleError(
              'WALLET_PLAYER_MISMATCH',
              'Wallet does not belong to player',
            );
          if (wager.money.currency !== wallet.currency)
            throw new CurrencyMismatchError();

          reference = await this.findReference(em, wager, input);
          const target = reference ? restoreWager(reference) : undefined;

          if (wager.requiresReference() && !target?.isTerminal()) {
            if (target) wager.validateReferenceTarget(target);
            wager.markPendingReference();
          } else {
            entry = wallet.apply(wager, {
              ledgerEntryId: randomUUID(),
              referencedTransaction: target,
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

        if (entry) {
          const updated = await em.nativeUpdate(
            WalletRecord,
            { id: row.id, version: row.version, balance: row.balance },
            {
              balance: wallet.balance.toString(),
              version: wallet.version,
              updatedAt: now,
            },
          );
          if (updated !== 1)
            throw new Error('Locked wallet changed unexpectedly');
        }

        const snapshot: WagerSnapshot = {
          transactionId: wager.id,
          walletId: wallet.id,
          status: wager.status,
          balance:
            wager.playerId === wallet.playerId ? wallet.balance.toJSON() : null,
          ...(wager.failureCode ? { failureCode: wager.failureCode } : {}),
        };
        const pending = wager.status === 'PENDING_REFERENCE';

        em.create(WagerRecord, {
          id: wager.id,
          walletId: wallet.id,
          playerId: input.playerId,
          providerId: input.providerId,
          externalTransactionId: input.externalTransactionId,
          roundId: input.roundId,
          gameId: input.gameId,
          kind: input.kind,
          referenceExternalTransactionId: input.referenceExternalTransactionId,
          amount: money.toString(),
          currency: money.currency,
          status: wager.status,
          failureCode: wager.failureCode,
          referenceTransactionId: reference?.id,
          payloadHash,
          responseSnapshot: snapshot,
          referenceNextAttemptAt: pending
            ? new Date(now.getTime() + 1_000)
            : null,
          referenceExpiresAt: pending
            ? new Date(now.getTime() + REFERENCE_TTL_MS)
            : null,
          createdAt: now,
          updatedAt: now,
        });
        this.bindKey(em, input, wager.id);
        if (entry) recordLedger(em, entry, now);
        this.recordEvents(em, input, wager, wallet, now, entry);

        return { ...snapshot, idempotentReplay: false };
      },
      COLLISION_CONSTRAINTS,
    );
  }

  private async findReplay(
    em: EntityManager,
    input: ProcessWagerCommand,
    hash: string,
  ): Promise<WagerResult | undefined> {
    const key = await em.findOne(WagerKey, {
      providerId: input.providerId,
      idempotencyKey: input.idempotencyKey,
    });
    const existing = key
      ? await em.findOneOrFail(WagerRecord, key.transactionId)
      : await em.findOne(WagerRecord, {
          providerId: input.providerId,
          externalTransactionId: input.externalTransactionId,
        });
    if (!existing) return;
    if (existing.payloadHash !== hash)
      throw new WageringError('TRANSACTION_ID_CONFLICT');
    if (!existing.responseSnapshot)
      throw new Error('Wager is missing its original response snapshot');

    if (!key) this.bindKey(em, input, existing.id);

    return { ...existing.responseSnapshot, idempotentReplay: true };
  }

  private bindKey(
    em: EntityManager,
    input: ProcessWagerCommand,
    id: string,
  ): void {
    em.create(WagerKey, {
      providerId: input.providerId,
      idempotencyKey: input.idempotencyKey,
      transactionId: id,
    });
  }

  private async findReference(
    em: EntityManager,
    wager: WagerTransaction,
    input: ProcessWagerCommand,
  ): Promise<WagerRow | null> {
    const referenceId = wager.referenceExternalTransactionId;
    if (!referenceId) return null;

    if (wager.requiresReference()) {
      const previous = await em.findOne(WagerRecord, {
        providerId: input.providerId,
        walletId: wager.walletId,
        referenceExternalTransactionId: referenceId,
        kind: input.kind,
        status: { $in: ['PENDING', 'PENDING_REFERENCE', 'PROCESSED'] },
      });
      if (previous)
        throw new WagerRuleError(
          'REVERSAL_ALREADY_APPLIED',
          'A reversal of this kind already exists',
        );
    }

    return em.findOne(WagerRecord, {
      providerId: input.providerId,
      externalTransactionId: referenceId,
    });
  }

  private recordEvents(
    em: EntityManager,
    input: ProcessWagerCommand,
    wager: WagerTransaction,
    wallet: Wallet,
    now: Date,
    entry?: WalletLedgerEntry,
  ): void {
    const metadata = {
      eventId: randomUUID(),
      aggregateId: wager.id,
      correlationId: input.correlationId ?? wager.id,
      causationId: input.causationId,
      occurredAt: now,
    };

    if (wager.status === 'PROCESSED')
      recordEvent(em, new WagerTransactionProcessed(metadata, wager), now);
    else if (wager.status === 'REJECTED')
      recordEvent(em, new WagerTransactionRejected(metadata, wager), now);
    else if (wager.status === 'PENDING_REFERENCE')
      recordEvent(
        em,
        new WagerTransactionPendingReference(metadata, wager),
        now,
      );
    else throw new Error('Unexpected wager status after processing');

    if (entry)
      recordEvent(
        em,
        new WalletBalanceChanged(
          { ...metadata, eventId: randomUUID(), aggregateId: wallet.id },
          wallet,
        ),
        now,
      );
  }
}

import {
  LockMode,
  type EntityManager,
  type InferEntity,
} from '@mikro-orm/postgresql';
import type {
  WagerRepository,
  StoredWager,
  WagerWrite,
  PendingReferenceUpdate,
} from '../../application/ports/wagering-persistence.js';
import type { WagerTransaction } from '../../domain/entities/wager-transaction.entity.js';
import type { WagerTransactionKind } from '../../domain/entities/wager-transaction.types.js';
import { WagerRecord } from './entities/wager-record.entity.js';
import { WagerKey } from './entities/wager-key.entity.js';
import { restoreWager } from './wager.mapper.js';

export class MikroWagerRepository implements WagerRepository {
  constructor(private readonly em: EntityManager) {}

  async findByKey(
    providerId: string,
    idempotencyKey: string,
  ): Promise<StoredWager | null> {
    const key = await this.em.findOne(WagerKey, { providerId, idempotencyKey });
    return key
      ? this.toStored(
          await this.em.findOneOrFail(WagerRecord, key.transactionId),
        )
      : null;
  }

  async findByExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<StoredWager | null> {
    return this.toStored(
      await this.em.findOne(WagerRecord, { providerId, externalTransactionId }),
    );
  }

  async findActiveReversals(
    input: { providerId: string; walletId: string; kind: WagerTransactionKind },
    referenceExternalTransactionId: string,
    excludeId?: string,
  ): Promise<WagerTransaction[]> {
    const rows = await this.em.find(WagerRecord, {
      ...input,
      referenceExternalTransactionId,
      ...(excludeId && { id: { $ne: excludeId } }),
      status: { $in: ['PENDING', 'PENDING_REFERENCE', 'PROCESSED'] },
    });
    return rows.map(restoreWager);
  }

  bindKey(
    providerId: string,
    idempotencyKey: string,
    transactionId: string,
  ): void {
    this.em.create(WagerKey, { providerId, idempotencyKey, transactionId });
  }

  insert({ wager, now, ...metadata }: WagerWrite): void {
    this.em.create(WagerRecord, {
      id: wager.id,
      walletId: wager.walletId,
      playerId: wager.playerId,
      providerId: wager.providerId,
      externalTransactionId: wager.externalTransactionId,
      roundId: wager.roundId,
      gameId: wager.gameId,
      kind: wager.kind,
      referenceExternalTransactionId: wager.referenceExternalTransactionId,
      amount: wager.money.toString(),
      currency: wager.money.currency,
      status: wager.status,
      failureCode: wager.failureCode,
      ...metadata,
      createdAt: now,
      updatedAt: now,
    });
  }

  async lockPending(
    id: string,
    referenceLeaseToken: string,
    now: Date,
  ): Promise<StoredWager | null> {
    return this.toStored(
      await this.em.findOne(
        WagerRecord,
        {
          id,
          status: 'PENDING_REFERENCE',
          referenceLeaseToken,
          referenceLeaseUntil: { $gt: now },
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      ),
    );
  }

  async updatePending(update: PendingReferenceUpdate): Promise<void> {
    const updated = await this.em.nativeUpdate(
      WagerRecord,
      {
        id: update.transactionId,
        status: 'PENDING_REFERENCE',
        referenceLeaseToken: update.leaseToken,
      },
      {
        referenceAttempts: update.attempts,
        referenceNextAttemptAt: update.nextAttemptAt,
        referenceTransactionId: update.referenceTransactionId,
        referenceLeaseToken: null,
        referenceLeaseUntil: null,
        updatedAt: update.now,
        ...(update.terminal && {
          status: update.terminal.status,
          failureCode: update.terminal.failureCode ?? null,
        }),
      },
    );
    if (updated !== 1) throw new Error('Pending reference lease was lost');
  }

  private toStored(
    row: InferEntity<typeof WagerRecord> | null,
  ): StoredWager | null {
    return (
      row && {
        wager: restoreWager(row),
        payloadHash: row.payloadHash ?? null,
        responseSnapshot: row.responseSnapshot ?? null,
        referenceTransactionId: row.referenceTransactionId ?? null,
        referenceAttempts: row.referenceAttempts,
        referenceExpiresAt: row.referenceExpiresAt ?? null,
      }
    );
  }
}

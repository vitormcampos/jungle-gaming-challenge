import { defineEntity, p } from '@mikro-orm/postgresql';
import type { WagerFailureCode } from '../../../domain/domain-error.types.js';
import type {
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../../domain/entities/wager-transaction.types.js';
import type { WagerSnapshot } from '../../../application/wagering.types.js';
import { WalletRecord } from './wallet-record.entity.js';

export const WagerRecord = defineEntity({
  name: 'WagerRecord',
  tableName: 'wager_transactions',
  properties: {
    id: p.uuid().primary(),
    walletId: () => p.manyToOne(WalletRecord).mapToPk().fieldName('wallet_id'),
    playerId: p.text(),
    providerId: p.text().nullable(),
    externalTransactionId: p.text().nullable(),
    roundId: p.text().nullable(),
    gameId: p.text().nullable(),
    kind: p.text().$type<WagerTransactionKind>(),
    status: p.text().$type<WagerTransactionStatus>(),
    currency: p.string().columnType('char(3)'),
    amount: p.decimal().precision(20).scale(2),
    referenceExternalTransactionId: p.text().nullable(),
    referenceTransactionId: p.uuid().nullable(),
    failureCode: p.text().$type<WagerFailureCode>().nullable(),
    payloadHash: p.text().nullable(),
    responseSnapshot: p.json<WagerSnapshot>().nullable(),
    referenceAttempts: p.integer().default(0),
    referenceNextAttemptAt: p.datetime().columnType('timestamptz').nullable(),
    referenceExpiresAt: p.datetime().columnType('timestamptz').nullable(),
    referenceLeaseUntil: p.datetime().columnType('timestamptz').nullable(),
    referenceLeaseToken: p.uuid().nullable(),
    createdAt: p.datetime().columnType('timestamptz'),
    updatedAt: p.datetime().columnType('timestamptz'),
  },
});

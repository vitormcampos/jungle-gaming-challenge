import { defineEntity, p } from '@mikro-orm/postgresql';
import type { LedgerDirection } from '../../../domain/entities/wallet-ledger-entry.types.js';
import { WagerRecord } from './wager-record.entity.js';
import { WalletRecord } from './wallet-record.entity.js';

export const LedgerRecord = defineEntity({
  name: 'LedgerRecord',
  tableName: 'wallet_ledger_entries',
  properties: {
    id: p.uuid().primary(),
    walletId: () => p.manyToOne(WalletRecord).mapToPk().fieldName('wallet_id'),
    transactionId: () =>
      p.manyToOne(WagerRecord).mapToPk().fieldName('transaction_id'),
    direction: p.text().$type<LedgerDirection>(),
    currency: p.string().columnType('char(3)'),
    amount: p.decimal().precision(20).scale(2),
    balanceBefore: p.decimal().precision(20).scale(2),
    balanceAfter: p.decimal().precision(20).scale(2),
    createdAt: p.datetime().columnType('timestamptz'),
  },
});

import { defineEntity, p } from '@mikro-orm/postgresql';
import { WagerRecord } from './wager-record.entity.js';

export const WagerKey = defineEntity({
  name: 'WagerKey',
  tableName: 'wager_idempotency_keys',
  properties: {
    providerId: p.text().primary(),
    idempotencyKey: p.text().primary(),
    transactionId: () =>
      p.manyToOne(WagerRecord).mapToPk().fieldName('transaction_id'),
  },
});

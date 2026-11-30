import { defineEntity, p } from '@mikro-orm/postgresql';
import type { IntegrationEventEnvelope } from '../../../domain/events/integration-event.types.js';

export const OutboxRecord = defineEntity({
  name: 'OutboxRecord',
  tableName: 'outbox_messages',
  properties: {
    eventId: p.uuid().primary(),
    aggregateId: p.uuid(),
    eventType: p.text(),
    version: p.integer(),
    payload: p.json<IntegrationEventEnvelope<string, object>>(),
    attempts: p.integer().default(0),
    createdAt: p.datetime().columnType('timestamptz'),
    availableAt: p.datetime().columnType('timestamptz'),
    leaseUntil: p.datetime().columnType('timestamptz').nullable(),
    leaseToken: p.uuid().nullable(),
    publishedAt: p.datetime().columnType('timestamptz').nullable(),
  },
});

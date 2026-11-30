import type { EntityManager } from '@mikro-orm/postgresql';
import type { OutboxRepository } from '../../application/ports/wagering-persistence.js';
import type { IntegrationEvent } from '../../domain/events/integration-event.js';
import { OutboxRecord } from './entities/outbox-record.entity.js';

export class MikroOutboxRepository implements OutboxRepository {
  constructor(private readonly em: EntityManager) {}

  append(event: IntegrationEvent<string, object>, now: Date): void {
    this.em.create(OutboxRecord, {
      eventId: event.eventId,
      aggregateId: event.aggregateId,
      eventType: event.eventType,
      version: event.version,
      payload: event.toJSON(),
      createdAt: now,
      availableAt: now,
    });
  }
}

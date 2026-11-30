import type { EntityManager } from '@mikro-orm/postgresql';
import type { InboxRepository } from '../../application/ports/wagering-persistence.js';

export class MikroInboxRepository implements InboxRepository {
  constructor(private readonly em: EntityManager) {}

  async reserve(
    consumer: string,
    messageId: string,
    hash: string,
  ): Promise<'INSERTED' | 'DUPLICATE' | 'CONFLICT'> {
    const inserted = await this.em.execute<{ message_id: string }[]>(
      `
      INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
      VALUES (?, ?, ?, now(), now()) ON CONFLICT (consumer_name, message_id) DO NOTHING RETURNING message_id`,
      [consumer, messageId, hash],
    );
    if (inserted.length) return 'INSERTED';
    const [existing] = await this.em.execute<{ payload_hash: string }[]>(
      'SELECT payload_hash FROM inbox_messages WHERE consumer_name = ? AND message_id = ?',
      [consumer, messageId],
    );
    return existing?.payload_hash === hash ? 'DUPLICATE' : 'CONFLICT';
  }
}

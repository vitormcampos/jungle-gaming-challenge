import { Migrator } from '@mikro-orm/migrations';
import { defineConfig } from '@mikro-orm/postgresql';
import { InboxRecord } from '../src/wagering/infrastructure/persistence/entities/inbox-record.entity.js';
import { LedgerRecord } from '../src/wagering/infrastructure/persistence/entities/ledger-record.entity.js';
import { OutboxRecord } from '../src/wagering/infrastructure/persistence/entities/outbox-record.entity.js';
import { WagerKey } from '../src/wagering/infrastructure/persistence/entities/wager-key.entity.js';
import { WagerRecord } from '../src/wagering/infrastructure/persistence/entities/wager-record.entity.js';
import { WalletRecord } from '../src/wagering/infrastructure/persistence/entities/wallet-record.entity.js';
import { Migration20261129000000 } from './migrations/Migration20261129000000.js';

export function postgresConfig(clientUrl: string) {
  return defineConfig({
    clientUrl,
    entities: [
      WalletRecord,
      WagerRecord,
      LedgerRecord,
      WagerKey,
      InboxRecord,
      OutboxRecord,
    ],
    extensions: [Migrator],
    migrations: {
      migrationsList: [Migration20261129000000],
      snapshot: false,
    },
  });
}

import { Migrator } from '@mikro-orm/migrations';
import { defineConfig } from '@mikro-orm/postgresql';
import { InboxRecord } from './entities/inbox-record.entity.js';
import { LedgerRecord } from './entities/ledger-record.entity.js';
import { OutboxRecord } from './entities/outbox-record.entity.js';
import { WagerKey } from './entities/wager-key.entity.js';
import { WagerRecord } from './entities/wager-record.entity.js';
import { WalletRecord } from './entities/wallet-record.entity.js';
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

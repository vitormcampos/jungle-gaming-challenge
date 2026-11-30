import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MikroORM } from '@mikro-orm/postgresql';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { postgresConfig } from '../db/postgres.config.js';
import { Money } from '../src/wagering/domain/value-objects/money.js';
import { WalletRecord } from '../src/wagering/infrastructure/persistence/entities/wallet-record.entity.js';

const exec = promisify(execFile);

it('runs reversible migrations and enforces PostgreSQL constraints', async () => {
  const container = await new PostgreSqlContainer('postgres:16-alpine').start();

  try {
    const databaseUrl = container.getConnectionUri();
    const migrate = (direction: 'up' | 'down') =>
      exec('bun', ['--no-env-file', 'run', `migration:${direction}`], {
        env: { ...process.env, DATABASE_URL: databaseUrl },
      });

    await migrate('up');
    const orm = await MikroORM.init(postgresConfig(databaseUrl));

    try {
      await expect(orm.migrator.up()).resolves.toEqual([]);

      const em = orm.em.fork();
      const id = crypto.randomUUID();
      const record = em.create(WalletRecord, {
        id,
        playerId: 'player',
        currency: 'BRL',
        balance: '999999999999999999.99',
        version: 1n,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await em.flush();
      em.clear();

      const loaded = await em.findOneOrFail(WalletRecord, id);
      expect(
        Money.from({
          amount: loaded.balance,
          currency: loaded.currency,
        }).toString(),
      ).toBe(record.balance);
      expect(loaded.version).toBe(1n);

      await expect(
        em.execute('UPDATE wallets SET balance = -0.01'),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        em.execute('UPDATE wallets SET balance = 1.001'),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        em.execute("UPDATE wallets SET currency = 'brl'"),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        em.execute('UPDATE wallet_ledger_entries SET amount = 1.00'),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        em.execute('DELETE FROM wallet_ledger_entries'),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        em.execute('TRUNCATE wallet_ledger_entries'),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        em.execute(
          'INSERT INTO wallets SELECT ?, player_id, currency, balance, version, created_at, updated_at FROM wallets',
          [crypto.randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '23505' });

      const inboxInsert =
        'INSERT INTO inbox_messages VALUES (?, ?, ?, now(), now())';
      const inboxMessage = ['consumer', 'message-id', 'a'.repeat(64)];
      await em.execute(inboxInsert, inboxMessage);
      await expect(em.execute(inboxInsert, inboxMessage)).rejects.toMatchObject(
        { code: '23505' },
      );

      const indexes = await em.execute<
        { indexname: string }[]
      >(`SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public'`);
      expect(indexes.map(({ indexname }) => indexname)).toEqual(
        expect.arrayContaining([
          'wagers_wallet_created_idx',
          'wagers_provider_external_unique',
          'wagers_pending_idx',
          'wagers_active_reversal_unique',
          'ledger_cursor_idx',
          'outbox_pending_idx',
        ]),
      );

      await migrate('down');
      expect(
        await em.execute("SELECT to_regclass('wallets') AS table_name"),
      ).toEqual([{ table_name: null }]);

      await orm.migrator.up();
      expect(await em.fork().count(WalletRecord)).toBe(0);
    } finally {
      await orm.close();
    }
  } finally {
    await container.stop();
  }
});

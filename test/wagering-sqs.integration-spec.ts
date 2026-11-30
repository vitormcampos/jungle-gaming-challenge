import { randomUUID } from 'node:crypto';
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { MikroORM } from '@mikro-orm/postgresql';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from 'testcontainers';
import { validateEnvironment } from '../src/config/environment.js';
import { CreateWallet } from '../src/wagering/application/create-wallet.js';
import { ProcessWagerTransaction } from '../src/wagering/application/process-wager-transaction.js';
import { MikroWageringPersistence } from '../src/wagering/infrastructure/persistence/mikro-wagering-persistence.js';
import { wagerRequestInput } from '../src/wagering/presentation/wager-request-input.js';
import { postgresConfig } from '../db/postgres.config.js';
import { HealthModule } from '../src/health/health.module.js';
import { PendingReferenceRecoveryService } from '../src/wagering/tasks/pending-reference-recovery.service.js';
import { OutboxRelay } from '../src/wagering/infrastructure/sqs/outbox-relay.js';
import { WagerConsumer } from '../src/wagering/infrastructure/sqs/wager-consumer.js';
import { WagerQueues } from '../src/wagering/infrastructure/sqs/wager-queues.js';
import { waitFor } from './fixtures/wait-for.js';
import { stubWagerMetrics } from './fixtures/wager-metrics.js';

const metrics = stubWagerMetrics();

let pg: StartedPostgreSqlContainer | undefined;
let sqs: StartedTestContainer | undefined;
let orm: MikroORM;
let queues: WagerQueues;
let healthApp: INestApplication | undefined;
const money = (amount: string) => ({ amount, currency: 'BRL' });

beforeAll(async () => {
  pg = await new PostgreSqlContainer('postgres:16-alpine').start();
  sqs = await new GenericContainer('ministackorg/ministack:1.5.45')
    .withEnvironment({ SERVICES: 'sqs', PERSIST_STATE: '0' })
    .withExposedPorts(4566)
    .withWaitStrategy(Wait.forHttp('/_ministack/ready', 4566))
    .start();

  const databaseUrl = pg.getConnectionUri();
  orm = await MikroORM.init(postgresConfig(databaseUrl));
  await orm.migrator.up();

  const environment = validateEnvironment({
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    AWS_ENDPOINT_URL: `http://${sqs.getHost()}:${sqs.getMappedPort(4566)}`,
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
  });
  queues = new WagerQueues(new ConfigService(environment));

  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        validate: () => environment,
      }),
      MikroOrmModule.forRoot(postgresConfig(databaseUrl)),
      ScheduleModule.forRoot(),
      HealthModule,
    ],
  })
    .overrideProvider(WagerConsumer)
    .useValue({})
    .overrideProvider(OutboxRelay)
    .useValue({})
    .overrideProvider(PendingReferenceRecoveryService)
    .useValue({})
    .compile();
  healthApp = module.createNestApplication({ logger: false });
  await healthApp.init();
});

afterAll(async () => {
  queues?.onApplicationShutdown();

  try {
    await healthApp?.close();
    await orm?.close();
  } finally {
    await Promise.all([pg?.stop(), sqs?.stop()]);
  }
});

const open = () =>
  new CreateWallet(
    new MikroWageringPersistence(orm.em, metrics),
    metrics,
  ).execute({
    playerId: randomUUID(),
    openingBalance: money('100.00'),
  });
const consumer = () =>
  new WagerConsumer(
    queues,
    new ProcessWagerTransaction(
      new MikroWageringPersistence(orm.em, metrics),
      metrics,
    ),
    metrics,
  );

async function send(body: object, walletId: string) {
  await queues.client.send(
    new SendMessageCommand({
      QueueUrl: await queues.commandUrl(),
      MessageBody: JSON.stringify(body),
      MessageGroupId: walletId,
      MessageDeduplicationId: randomUUID(),
    }),
  );
}

it('commits Inbox with finance and a restarted consumer acks redelivery', async () => {
  const wallet = await open();
  const envelope = {
    type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    messageId: randomUUID(),
    data: {
      idempotencyKey: randomUUID(),
      walletId: wallet.walletId,
      playerId: wallet.playerId,
      providerId: 'ministack',
      gameId: 'g',
      roundId: 'r',
      externalTransactionId: randomUUID(),
      kind: 'BET',
      money: money('80.00'),
    },
  };
  await send(envelope, wallet.walletId);

  const originalSend = queues.client.send.bind(queues.client);
  let receipt: string | undefined;
  const crash = vi
    .spyOn(queues.client, 'send')
    .mockImplementationOnce(originalSend)
    .mockImplementationOnce(async (command) => {
      if (!(command instanceof DeleteMessageCommand))
        throw new Error('expected DeleteMessage');
      receipt = command.input.ReceiptHandle;
      throw new Error('simulated crash after commit');
    });

  try {
    await expect(consumer().receiveOnce()).rejects.toThrow('simulated crash');
  } finally {
    crash.mockRestore();
  }

  const em = orm.em.fork();
  expect(
    await em.execute(
      'SELECT message_id FROM inbox_messages WHERE message_id = ?',
      [envelope.messageId],
    ),
  ).toEqual([{ message_id: envelope.messageId }]);

  // Simulate expiration of the dead worker's visibility timeout without waiting 60 seconds.
  await queues.client.send(
    new ChangeMessageVisibilityCommand({
      QueueUrl: await queues.commandUrl(),
      ReceiptHandle: receipt,
      VisibilityTimeout: 0,
    }),
  );
  await consumer().receiveOnce(1);

  await send(
    { ...envelope, data: { ...envelope.data, money: money('1.00') } },
    randomUUID(),
  );
  for (let i = 0; i < 6; i++) await consumer().receiveOnce();

  expect(
    await em.execute(
      `SELECT balance::text, version::text,
    (SELECT sum(CASE direction WHEN 'DEBIT' THEN -amount ELSE amount END)::text FROM wallet_ledger_entries WHERE wallet_id = wallets.id) AS ledger,
    (SELECT count(*)::text FROM wallet_ledger_entries WHERE wallet_id = wallets.id) AS entries FROM wallets WHERE id = ?`,
      [wallet.walletId],
    ),
  ).toEqual([
    { balance: '20.00', version: '2', ledger: '20.00', entries: '2' },
  ]);
});

it('rolls Inbox back on infrastructure failure and later commits and acks a business rejection', async () => {
  const wallet = await open();
  const command = {
    type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    messageId: randomUUID(),
    data: {
      idempotencyKey: randomUUID(),
      walletId: wallet.walletId,
      playerId: wallet.playerId,
      providerId: 'ministack',
      gameId: 'g',
      roundId: 'r',
      externalTransactionId: randomUUID(),
      kind: 'BET',
      money: money('120.00'),
    },
  };
  await send(command, wallet.walletId);

  const em = orm.em.fork();
  await em.execute(
    `CREATE FUNCTION integration_break_rejection() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'temporary outage'; END; $$`,
  );
  await em.execute(
    `CREATE TRIGGER integration_break_rejection BEFORE INSERT ON outbox_messages FOR EACH STATEMENT EXECUTE FUNCTION integration_break_rejection()`,
  );

  try {
    await consumer().receiveOnce(1);
    expect(
      await em.execute(
        'SELECT message_id FROM inbox_messages WHERE message_id = ?',
        [command.messageId],
      ),
    ).toEqual([]);
    expect(
      await em.execute(
        'SELECT status FROM wager_transactions WHERE external_transaction_id = ?',
        [command.data.externalTransactionId],
      ),
    ).toEqual([]);
  } finally {
    await em.execute(
      'DROP TRIGGER integration_break_rejection ON outbox_messages',
    );
    await em.execute('DROP FUNCTION integration_break_rejection()');
  }

  await waitFor(
    async () => {
      await consumer().receiveOnce();
      expect(
        await em.execute(
          'SELECT message_id FROM inbox_messages WHERE message_id = ?',
          [command.messageId],
        ),
      ).toHaveLength(1);
    },
    { timeout: 6000, interval: 250 },
  );

  expect(
    await em.execute(
      'SELECT status, failure_code FROM wager_transactions WHERE external_transaction_id = ?',
      [command.data.externalTransactionId],
    ),
  ).toEqual([{ status: 'REJECTED', failure_code: 'INSUFFICIENT_FUNDS' }]);
  expect(
    await em.execute(
      'SELECT message_id FROM inbox_messages WHERE message_id = ?',
      [command.messageId],
    ),
  ).toHaveLength(1);
  expect(
    await em.execute(
      `SELECT balance::text, version::text,
    (SELECT sum(CASE direction WHEN 'DEBIT' THEN -amount ELSE amount END)::text FROM wallet_ledger_entries WHERE wallet_id = wallets.id) AS ledger FROM wallets WHERE id = ?`,
      [wallet.walletId],
    ),
  ).toEqual([{ balance: '100.00', version: '1', ledger: '100.00' }]);
});

it('redrives malformed messages to the configured FIFO DLQ', async () => {
  const tag = randomUUID();
  await send({ version: 99, messageId: tag }, tag);
  for (let i = 0; i < 7; i++) await consumer().receiveOnce();

  const { QueueUrl } = await queues.client.send(
    new GetQueueUrlCommand({ QueueName: 'wager-transactions-dlq.fifo' }),
  );
  const { Messages } = await queues.client.send(
    new ReceiveMessageCommand({
      QueueUrl,
      WaitTimeSeconds: 2,
      MaxNumberOfMessages: 10,
    }),
  );
  expect(Messages?.some((message) => message.Body?.includes(tag))).toBe(true);
});

it('stops polling on shutdown and drains a financial command already in flight', async () => {
  const wallet = await open();
  const messageId = randomUUID();
  await send(
    {
      type: 'WagerTransactionRequested',
      occurredAt: new Date().toISOString(),
      messageId,
      data: {
        idempotencyKey: randomUUID(),
        walletId: wallet.walletId,
        playerId: wallet.playerId,
        providerId: 'ministack',
        gameId: 'g',
        roundId: 'r',
        externalTransactionId: randomUUID(),
        kind: 'BET',
        money: money('20.00'),
      },
    },
    wallet.walletId,
  );
  const blocker = orm.em.fork();
  await blocker.begin();
  const processor = new ProcessWagerTransaction(
    new MikroWageringPersistence(orm.em, metrics),
    metrics,
  );
  const execute = vi.spyOn(processor, 'execute');
  const worker = new WagerConsumer(queues, processor, metrics);
  let shutdown: Promise<void> | undefined;

  try {
    await blocker.execute('SELECT id FROM wallets WHERE id = ? FOR UPDATE', [
      wallet.walletId,
    ]);
    worker.onApplicationBootstrap();
    await waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

    let drained = false;
    shutdown = worker.beforeApplicationShutdown().then(() => {
      drained = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(drained).toBe(false);
  } finally {
    await blocker.rollback();
    await (shutdown ?? worker.beforeApplicationShutdown());
  }

  const { Messages } = await queues.client.send(
    new ReceiveMessageCommand({ QueueUrl: await queues.commandUrl() }),
  );
  expect(Messages ?? []).toHaveLength(0);

  const em = orm.em.fork();
  expect(
    await em.execute(
      'SELECT message_id FROM inbox_messages WHERE message_id = ?',
      [messageId],
    ),
  ).toHaveLength(1);
  expect(
    await em.execute(
      `SELECT balance::text, version::text,
    (SELECT sum(CASE direction WHEN 'DEBIT' THEN -amount ELSE amount END)::text FROM wallet_ledger_entries WHERE wallet_id = wallets.id) AS ledger FROM wallets WHERE id = ?`,
      [wallet.walletId],
    ),
  ).toEqual([{ balance: '80.00', version: '2', ledger: '80.00' }]);
});

async function drainEvents() {
  const QueueUrl = await queues.eventUrl();
  const result: Array<Record<string, unknown>> = [];

  for (;;) {
    const { Messages } = await queues.client.send(
      new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10 }),
    );
    if (!Messages?.length) return result;

    for (const message of Messages) {
      result.push(JSON.parse(message.Body!) as Record<string, unknown>);
      await queues.client.send(
        new DeleteMessageCommand({
          QueueUrl,
          ReceiptHandle: message.ReceiptHandle,
        }),
      );
    }
  }
}

it('publishes committed rows with two competing relays and no duplicates under active leases', async () => {
  const em = orm.em.fork();
  await em.execute(
    `UPDATE outbox_messages SET available_at = now() + interval '1 day' WHERE published_at IS NULL`,
  );
  const wallet = await open();
  const first = new OutboxRelay(orm.em, queues, metrics);
  await using secondOrm = await MikroORM.init(
    postgresConfig(pg!.getConnectionUri()),
  );
  const second = new OutboxRelay(secondOrm.em, queues, metrics);

  expect(
    await Promise.all([first.publishOnce(), second.publishOnce()]),
  ).toEqual([true, true]);
  expect(await first.publishOnce()).toBe(false);

  const messages = await drainEvents();
  expect(messages).toHaveLength(2);
  expect(messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        eventType: 'WalletBalanceChanged',
        aggregateId: wallet.walletId,
        version: 1,
        correlationId: expect.any(String),
        data: expect.objectContaining({
          transactionId: expect.any(String),
          direction: 'CREDIT',
          money: money('100.00'),
          balanceBefore: money('0.00'),
          balanceAfter: money('100.00'),
          walletVersion: 1,
        }),
      }),
      expect.objectContaining({
        eventType: 'WagerTransactionProcessed',
        version: 1,
        correlationId: expect.any(String),
      }),
    ]),
  );

  for (const event of messages) {
    expect(
      await em.execute(
        'SELECT attempts FROM outbox_messages WHERE event_id = ? AND published_at IS NOT NULL',
        [event.eventId],
      ),
    ).toEqual([{ attempts: 1 }]);
  }
});

it('backs off on broker failure and republishes the same eventId after a post-send crash', async () => {
  await open();
  const em = orm.em.fork();
  const relay = new OutboxRelay(orm.em, queues, metrics);
  const missing = vi
    .spyOn(queues, 'eventUrl')
    .mockResolvedValueOnce(`${await queues.eventUrl()}-missing`);
  try {
    expect(await relay.publishOnce()).toBe(true);
  } finally {
    missing.mockRestore();
  }

  const [retry] = await em.execute<
    { event_id: string; attempts: number }[]
  >(`SELECT event_id, attempts FROM outbox_messages
    WHERE published_at IS NULL AND attempts = 1 AND lease_token IS NULL AND available_at > now()`);
  expect(retry?.attempts).toBe(1);
  expect(await drainEvents()).toHaveLength(0);

  await em.execute(
    `UPDATE outbox_messages SET available_at = now() - interval '1 hour' WHERE event_id = ?`,
    [retry.event_id],
  );
  await em.execute(
    `CREATE FUNCTION integration_break_mark() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated post-send crash'; END; $$`,
  );
  await em.execute(
    `CREATE TRIGGER integration_break_mark BEFORE UPDATE OF published_at ON outbox_messages FOR EACH STATEMENT EXECUTE FUNCTION integration_break_mark()`,
  );

  try {
    await expect(relay.publishOnce()).rejects.toThrow(
      'simulated post-send crash',
    );
  } finally {
    await em.execute('DROP TRIGGER integration_break_mark ON outbox_messages');
    await em.execute('DROP FUNCTION integration_break_mark()');
  }

  const [original] = await drainEvents();
  expect(original.eventId).toBe(retry.event_id);

  const restarted = new OutboxRelay(orm.em, queues, metrics);
  expect(await restarted.publishOnce()).toBe(true); // Publishes the other opening event, not the leased one.
  expect(await restarted.publishOnce()).toBe(false);

  await em.execute(
    `UPDATE outbox_messages SET lease_until = now() - interval '1 second' WHERE event_id = ?`,
    [retry.event_id],
  );
  expect(await restarted.publishOnce()).toBe(true);
  expect(await drainEvents()).toContainEqual(original);
  expect(
    await em.execute(
      'SELECT attempts FROM outbox_messages WHERE event_id = ? AND published_at IS NOT NULL',
      [retry.event_id],
    ),
  ).toEqual([{ attempts: 3 }]);
});

it('publishes already committed legacy event envelopes without losing their eventId', async () => {
  const wallet = await open();
  const em = orm.em.fork();
  await em.execute(
    "UPDATE outbox_messages SET available_at = now() + interval '1 day' WHERE published_at IS NULL",
  );
  const eventId = randomUUID();
  const legacy = {
    eventId,
    aggregateId: wallet.walletId,
    eventType: 'WalletBalanceChanged',
    version: 1,
    correlationId: randomUUID(),
    occurredAt: new Date().toISOString(),
    payload: {
      walletId: wallet.walletId,
      playerId: wallet.playerId,
      balance: money('100.00'),
      version: '1',
    },
  };
  await em.execute(
    `INSERT INTO outbox_messages (event_id, aggregate_id, event_type, version, payload, created_at, available_at)
    VALUES (?, ?, ?, 1, ?::jsonb, now(), now())`,
    [eventId, wallet.walletId, legacy.eventType, JSON.stringify(legacy)],
  );
  expect(await new OutboxRelay(orm.em, queues, metrics).publishOnce()).toBe(
    true,
  );
  expect(await drainEvents()).toContainEqual(legacy);
  expect(
    await em.execute(
      'SELECT event_id FROM outbox_messages WHERE event_id = ? AND published_at IS NOT NULL',
      [eventId],
    ),
  ).toEqual([{ event_id: eventId }]);
  expect(
    await em.execute(
      `SELECT balance::text,
    (SELECT sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)::text FROM wallet_ledger_entries WHERE wallet_id = wallets.id) AS ledger
    FROM wallets WHERE id = ?`,
      [wallet.walletId],
    ),
  ).toEqual([{ balance: '100.00', ledger: '100.00' }]);
});

function requested(wallet: { walletId: string; playerId: string }) {
  return {
    messageId: randomUUID(),
    type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    data: {
      walletId: wallet.walletId,
      playerId: wallet.playerId,
      providerId: 'permanent-test',
      externalTransactionId: randomUUID(),
      idempotencyKey: randomUUID(),
      gameId: 'game',
      roundId: 'round',
      kind: 'BET',
      money: money('20.00'),
    },
  };
}

it('audits a permanent storage failure atomically, ACKs it and replays its original snapshot', async () => {
  const wallet = await open();
  const envelope = requested(wallet);
  const em = orm.em.fork();
  await em.execute(`CREATE FUNCTION fail_permanent_debit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.direction = 'DEBIT' THEN RAISE EXCEPTION 'deterministic storage failure' USING ERRCODE = '22001'; END IF; RETURN NEW; END $$`);
  await em.execute(
    `CREATE TRIGGER fail_permanent_debit BEFORE INSERT ON wallet_ledger_entries FOR EACH ROW EXECUTE FUNCTION fail_permanent_debit()`,
  );
  try {
    await send(envelope, wallet.walletId);
    await consumer().receiveOnce(1);
  } finally {
    await em.execute(
      'DROP TRIGGER fail_permanent_debit ON wallet_ledger_entries',
    );
    await em.execute('DROP FUNCTION fail_permanent_debit()');
  }
  const [row] = await em.execute<
    {
      id: string;
      status: string;
      failure_code: string;
      response_snapshot: object;
    }[]
  >(
    'SELECT id, status, failure_code, response_snapshot FROM wager_transactions WHERE provider_id = ? AND external_transaction_id = ?',
    [envelope.data.providerId, envelope.data.externalTransactionId],
  );
  expect(row).toMatchObject({
    status: 'FAILED',
    failure_code: 'PROCESSING_FAILED',
    response_snapshot: { balance: money('100.00') },
  });
  expect(
    await em.execute(
      'SELECT message_id FROM inbox_messages WHERE message_id = ?',
      [envelope.messageId],
    ),
  ).toHaveLength(1);
  expect(
    await em.execute(
      'SELECT transaction_id FROM wager_idempotency_keys WHERE provider_id = ? AND idempotency_key = ?',
      [envelope.data.providerId, envelope.data.idempotencyKey],
    ),
  ).toEqual([{ transaction_id: row.id }]);
  expect(
    await em.execute(
      'SELECT event_type FROM outbox_messages WHERE aggregate_id = ?',
      [row.id],
    ),
  ).toEqual([{ event_type: 'WagerTransactionFailed' }]);
  const processor = new ProcessWagerTransaction(
    new MikroWageringPersistence(orm.em, metrics),
    metrics,
  );
  const command = wagerRequestInput(envelope).command;
  await processor.execute({
    ...command,
    kind: 'WIN',
    externalTransactionId: randomUUID(),
    idempotencyKey: randomUUID(),
    money: money('10.00'),
  });
  await expect(processor.execute(command)).resolves.toMatchObject({
    status: 'FAILED',
    failureCode: 'PROCESSING_FAILED',
    balance: money('100.00'),
    idempotentReplay: true,
  });
  await send(
    { ...envelope, occurredAt: '2026-07-29T15:00:00.000Z' },
    wallet.walletId,
  );
  await consumer().receiveOnce(1);
  const { Messages } = await queues.client.send(
    new ReceiveMessageCommand({ QueueUrl: await queues.commandUrl() }),
  );
  expect(Messages ?? []).toHaveLength(0);
  expect(
    await em.execute(
      `SELECT balance::text, version::text,
    (SELECT sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)::text FROM wallet_ledger_entries WHERE wallet_id = wallets.id) AS ledger,
    (SELECT count(*)::int FROM wallet_ledger_entries WHERE wallet_id = wallets.id) AS entries FROM wallets WHERE id = ?`,
      [wallet.walletId],
    ),
  ).toEqual([
    { balance: '110.00', ledger: '110.00', entries: 2, version: '2' },
  ]);
  expect(
    await em.execute(
      'SELECT id FROM wager_transactions WHERE wallet_id = ? AND status = ?',
      [wallet.walletId, 'FAILED'],
    ),
  ).toHaveLength(1);
});

it('does not ACK when the permanent failure audit also cannot commit and redrives to DLQ', async () => {
  const wallet = await open();
  const envelope = requested(wallet);
  const em = orm.em.fork();
  const suffix = randomUUID();
  const isolated = new WagerQueues(
    new ConfigService(
      validateEnvironment({
        NODE_ENV: 'test',
        DATABASE_URL: pg!.getConnectionUri(),
        AWS_ENDPOINT_URL: `http://${sqs!.getHost()}:${sqs!.getMappedPort(4566)}`,
        AWS_ACCESS_KEY_ID: 'test',
        AWS_SECRET_ACCESS_KEY: 'test',
        WAGER_TRANSACTIONS_QUEUE_NAME: `audit-${suffix}.fifo`,
        WAGER_TRANSACTIONS_DLQ_NAME: `audit-dlq-${suffix}.fifo`,
      }),
    ),
  );
  const worker = new WagerConsumer(
    isolated,
    new ProcessWagerTransaction(
      new MikroWageringPersistence(orm.em, metrics),
      metrics,
    ),
    metrics,
  );
  const visibility: number[] = [];
  let acknowledgements = 0;
  isolated.client.middlewareStack.add(
    (next, context) => async (args) => {
      if (context.commandName === 'ChangeMessageVisibilityCommand')
        visibility.push(
          (args.input as { VisibilityTimeout: number }).VisibilityTimeout,
        );
      if (context.commandName === 'DeleteMessageCommand') acknowledgements++;
      return next(args);
    },
    { step: 'initialize', name: 'auditBoundary' },
  );
  await em.execute(`CREATE FUNCTION fail_permanent_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'audit unavailable' USING ERRCODE = '22001'; END $$`);
  await em.execute(
    `CREATE TRIGGER fail_permanent_audit BEFORE INSERT ON outbox_messages FOR EACH STATEMENT EXECUTE FUNCTION fail_permanent_audit()`,
  );
  try {
    await isolated.client.send(
      new SendMessageCommand({
        QueueUrl: await isolated.commandUrl(),
        MessageBody: JSON.stringify(envelope),
        MessageGroupId: wallet.walletId,
        MessageDeduplicationId: envelope.messageId,
      }),
    );
    // Broker redrive is asynchronous; keep the injected failure active until DLQ delivery is observed.
    await waitFor(
      async () => {
        await worker.receiveOnce();
        const { Messages } = await queues.client.send(
          new ReceiveMessageCommand({
            QueueUrl: await isolated.deadLetterUrl(),
            MaxNumberOfMessages: 10,
            WaitTimeSeconds: 1,
          }),
        );
        expect(
          Messages?.some((message) =>
            message.Body?.includes(envelope.messageId),
          ),
        ).toBe(true);
      },
      { timeout: 15_000, interval: 100 },
    );
    expect(visibility.length).toBeGreaterThanOrEqual(5);
    expect(visibility.every((seconds) => seconds === 0)).toBe(true);
    expect(acknowledgements).toBe(0);
  } finally {
    isolated.client.middlewareStack.remove('auditBoundary');
    isolated.onApplicationShutdown();
    await em.execute('DROP TRIGGER fail_permanent_audit ON outbox_messages');
    await em.execute('DROP FUNCTION fail_permanent_audit()');
  }
  expect(
    await em.execute(
      'SELECT message_id FROM inbox_messages WHERE message_id = ?',
      [envelope.messageId],
    ),
  ).toHaveLength(0);
  expect(
    await em.execute(
      'SELECT id FROM wager_transactions WHERE provider_id = ? AND external_transaction_id = ?',
      [envelope.data.providerId, envelope.data.externalTransactionId],
    ),
  ).toHaveLength(0);
  expect(
    await em.execute(
      `SELECT balance::text, version::text,
    (SELECT sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)::text FROM wallet_ledger_entries WHERE wallet_id = wallets.id) AS ledger
    FROM wallets WHERE id = ?`,
      [wallet.walletId],
    ),
  ).toEqual([{ balance: '100.00', ledger: '100.00', version: '1' }]);
});

it('reports PostgreSQL and SQS readiness independently', async () => {
  const http = request(healthApp!.getHttpServer());
  await http.get('/health/ready').expect(200);

  const healthQueues = healthApp!.get(WagerQueues);
  const unavailableSqs = vi
    .spyOn(healthQueues, 'checkAvailability')
    .mockRejectedValueOnce(new Error('private endpoint detail'));
  const sqsFailure = await http.get('/health/ready').expect(503);
  unavailableSqs.mockRestore();
  expect(sqsFailure.body.info.postgres.status).toBe('up');
  expect(sqsFailure.body.error.sqs).toMatchObject({
    status: 'down',
    message: 'SQS unavailable',
  });
  expect(JSON.stringify(sqsFailure.body)).not.toContain(
    'private endpoint detail',
  );

  await pg!.stop();
  pg = undefined;
  const postgresFailure = await http.get('/health/ready').expect(503);
  expect(postgresFailure.body.error.postgres).toMatchObject({
    status: 'down',
    message: 'PostgreSQL unavailable',
  });
  expect(postgresFailure.body.info.sqs.status).toBe('up');
});

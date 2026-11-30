import { randomUUID } from 'node:crypto';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { MikroORM } from '@mikro-orm/postgresql';
import { ConfigService } from '@nestjs/config';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import request from 'supertest';
import { postgresConfig } from '../db/postgres.config.js';
import { validateEnvironment } from '../src/config/environment.js';
import { RecoverPendingReference } from '../src/wagering/application/recover-pending-reference.js';
import { MikroWageringPersistence } from '../src/wagering/infrastructure/persistence/mikro-wagering-persistence.js';
import { stubWagerMetrics } from './fixtures/wager-metrics.js';
import { WagerRecord } from '../src/wagering/infrastructure/persistence/entities/wager-record.entity.js';
import { PendingReferenceClaimRepository } from '../src/wagering/infrastructure/persistence/pending-reference-claim.repository.js';
import { PendingReferenceRecoveryService } from '../src/wagering/tasks/pending-reference-recovery.service.js';
import { OutboxRelay } from '../src/wagering/infrastructure/sqs/outbox-relay.js';
import { WagerConsumer } from '../src/wagering/infrastructure/sqs/wager-consumer.js';
import { WagerQueues } from '../src/wagering/infrastructure/sqs/wager-queues.js';
import { WageringModule } from '../src/wagering/wagering.module.js';

let container: StartedPostgreSqlContainer | undefined;
let app: INestApplication | undefined;
const money = (amount: string) => ({ amount, currency: 'BRL' });

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  const databaseUrl = container.getConnectionUri();
  await using orm = await MikroORM.init(postgresConfig(databaseUrl));
  await orm.migrator.up();

  const module = await Test.createTestingModule({
    imports: [
      MikroOrmModule.forRoot(postgresConfig(databaseUrl)),
      ScheduleModule.forRoot(),
      WageringModule,
    ],
  })
    .overrideProvider(WagerQueues)
    .useValue({})
    .overrideProvider(WagerConsumer)
    .useValue({})
    .overrideProvider(PendingReferenceRecoveryService)
    .useValue({})
    .overrideProvider(OutboxRelay)
    .useValue({})
    .compile();

  app = module.createNestApplication({ logger: false });
  await app.init();
});

afterAll(async () => {
  try {
    await app?.close();
  } finally {
    await container?.stop();
  }
});

it('validates and exposes a reconciled, paginated financial flow', async () => {
  const http = request(app!.getHttpServer());
  const playerId = randomUUID();
  const openingBalance = money('100.00');
  const opened = await http
    .post('/wallets')
    .send({ playerId, initialBalance: openingBalance })
    .expect(201);
  const wallet = `/wallets/${opened.body.id}`;
  expect(opened.body).toEqual({
    id: expect.any(String),
    playerId,
    balance: openingBalance,
    version: 1,
  });
  expect(opened.headers['x-correlation-id']).toBeTruthy();

  await http
    .post('/wallets')
    .send({ playerId, initialBalance: openingBalance })
    .expect(409);

  const transactions = '/wagering/transactions';
  const wager = {
    playerId,
    walletId: opened.body.id,
    providerId: 'provider',
    gameId: 'game',
    roundId: 'round',
    externalTransactionId: 'bet',
    kind: 'BET',
    money: money('80.00'),
  };

  await http
    .post(transactions)
    .send(wager)
    .expect(400, { failureCode: 'INVALID_COMMAND' });
  await http
    .post(transactions)
    .set('Idempotency-Key', 'bet')
    .send({ ...wager, kind: 'OPENING' })
    .expect(400);
  await http
    .post(transactions)
    .set('Idempotency-Key', 'bet')
    .send({ ...wager, money: money('1.001') })
    .expect(400);

  const submitted = await http
    .post(transactions)
    .set('Idempotency-Key', 'bet')
    .send(wager)
    .expect(200);
  await http
    .post(transactions)
    .set('Idempotency-Key', 'bet')
    .send(wager)
    .expect(200, { ...submitted.body, idempotentReplay: true });
  await http
    .post(transactions)
    .set('Idempotency-Key', 'bet')
    .send({ ...wager, money: money('2.00') })
    .expect(409, { failureCode: 'TRANSACTION_ID_CONFLICT' });

  const rejected = await http
    .post(transactions)
    .set('Idempotency-Key', 'extra')
    .send({ ...wager, externalTransactionId: 'extra' })
    .expect(422);
  expect(rejected.body.failureCode).toBe('INSUFFICIENT_FUNDS');

  await http
    .post(transactions)
    .set('Idempotency-Key', 'refund')
    .send({
      ...wager,
      kind: 'REFUND',
      externalTransactionId: 'refund',
      referenceExternalTransactionId: 'future',
    })
    .expect(202);

  const byId = await http
    .get(`${transactions}/${submitted.body.transactionId}`)
    .expect(200);
  await http
    .get('/providers/provider/wagering/transactions/bet')
    .expect(200, byId.body);
  await http
    .get('/providers/other/wagering/transactions/bet')
    .expect(404, { failureCode: 'TRANSACTION_NOT_FOUND' });

  const balance = await http.get(wallet).expect(200);
  expect(balance.body).toMatchObject({
    id: opened.body.id,
    balance: money('20.00'),
    version: 2,
  });

  const first = await http
    .get(`${wallet}/ledger`)
    .query({ limit: 1 })
    .expect(200);
  const second = await http
    .get(`${wallet}/ledger`)
    .query({ limit: 1, cursor: first.body.nextCursor })
    .expect(200);
  expect(first.body.items[0].direction).toBe('CREDIT');
  expect(second.body.items[0].direction).toBe('DEBIT');
  expect(second.body.nextCursor).toBeNull();
  await http.get(`${wallet}/ledger`).query({ cursor: 'bad' }).expect(400);

  const reconciliation = await http
    .post(`${wallet}/reconciliation`)
    .expect(200);
  expect(reconciliation.body).toMatchObject({
    storedBalance: money('20.00'),
    calculatedBalance: money('20.00'),
    difference: money('0.00'),
    consistent: true,
    checkedEntries: 2,
  });
});

it('recovers an HTTP reversal after its referenced wager arrives', async () => {
  const http = request(app!.getHttpServer());
  const playerId = randomUUID();
  const opened = await http
    .post('/wallets')
    .send({ playerId, initialBalance: money('100.00') })
    .expect(201);
  const walletId: string = opened.body.id;
  const referenceExternalTransactionId = 'late-bet-' + randomUUID();
  const refund = {
    playerId,
    walletId,
    providerId: 'provider',
    gameId: 'game',
    roundId: 'round',
    externalTransactionId: 'refund-' + randomUUID(),
    referenceExternalTransactionId,
    kind: 'REFUND',
    money: money('80.00'),
  };
  const refundIdempotencyKey = 'refund-key-' + randomUUID();
  const pending = await http
    .post('/wagering/transactions')
    .set('Idempotency-Key', refundIdempotencyKey)
    .send(refund)
    .expect(202);

  await http
    .post('/wagering/transactions')
    .set('Idempotency-Key', 'bet-key-' + randomUUID())
    .send({
      ...refund,
      externalTransactionId: referenceExternalTransactionId,
      referenceExternalTransactionId: undefined,
      kind: 'BET',
      money: money('80.00'),
    })
    .expect(200);

  await using workerOrm = await MikroORM.init(
    postgresConfig(container!.getConnectionUri()),
  );
  const em = workerOrm.em.fork();
  const record = await em.findOneOrFail(
    WagerRecord,
    pending.body.transactionId,
  );
  const metrics = stubWagerMetrics();
  const worker = new PendingReferenceRecoveryService(
    new PendingReferenceClaimRepository(workerOrm.em),
    new RecoverPendingReference(
      new MikroWageringPersistence(workerOrm.em, metrics),
      metrics,
    ),
    new ConfigService(
      validateEnvironment({
        NODE_ENV: 'test',
        DATABASE_URL: container!.getConnectionUri(),
      }),
    ),
    new SchedulerRegistry(),
    metrics,
  );

  const due = record.referenceNextAttemptAt!;
  await em.execute(
    `UPDATE wager_transactions SET reference_next_attempt_at = ?, reference_expires_at = ?
     WHERE status = 'PENDING_REFERENCE' AND id <> ?`,
    [
      new Date(due.getTime() + 48 * 60 * 60 * 1_000),
      new Date(due.getTime() + 72 * 60 * 60 * 1_000),
      pending.body.transactionId,
    ],
  );
  expect(await worker.processDue(due)).toBe(1);

  const current = await http
    .get(`/wagering/transactions/${pending.body.transactionId}`)
    .expect(200);
  expect(current.body.status).toBe('PROCESSED');

  await http
    .post('/wagering/transactions')
    .set('Idempotency-Key', refundIdempotencyKey)
    .send(refund)
    .expect(202, { ...pending.body, idempotentReplay: true });

  const balance = await http.get(`/wallets/${walletId}`).expect(200);
  expect(balance.body).toMatchObject({
    balance: money('100.00'),
    version: 3,
  });
  const reconciliation = await http
    .post(`/wallets/${walletId}/reconciliation`)
    .expect(200);
  expect(reconciliation.body).toMatchObject({
    consistent: true,
    checkedEntries: 3,
  });
});

it('returns an audited FAILED result as 500 and preserves its snapshot on retry', async () => {
  const http = request(app!.getHttpServer());
  const playerId = randomUUID();
  const opened = await http
    .post('/wallets')
    .send({ playerId, initialBalance: money('100.00') })
    .expect(201);
  const walletId: string = opened.body.id;
  await using orm = await MikroORM.init(
    postgresConfig(container!.getConnectionUri()),
  );
  const em = orm.em.fork();
  await em.execute(`CREATE FUNCTION http_permanent_debit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'storage cannot represent debit' USING ERRCODE = '22001'; END $$`);
  await em.execute(
    'CREATE TRIGGER http_permanent_debit BEFORE INSERT ON wallet_ledger_entries FOR EACH ROW EXECUTE FUNCTION http_permanent_debit()',
  );

  const command = {
    walletId,
    playerId,
    providerId: 'provider',
    externalTransactionId: randomUUID(),
    roundId: 'round',
    gameId: 'game',
    kind: 'BET',
    money: money('20.00'),
  };
  const submit = () =>
    http
      .post('/wagering/transactions')
      .set('Idempotency-Key', command.externalTransactionId)
      .send(command);
  let failed;
  try {
    failed = await submit().expect(500);
    expect(failed.body).toMatchObject({
      status: 'FAILED',
      failureCode: 'PROCESSING_FAILED',
      balance: money('100.00'),
      idempotentReplay: false,
    });
    expect(failed.headers['x-correlation-id']).toBeTruthy();
  } finally {
    await em.execute(
      'DROP TRIGGER http_permanent_debit ON wallet_ledger_entries',
    );
    await em.execute('DROP FUNCTION http_permanent_debit()');
  }
  await submit().expect(500, { ...failed.body, idempotentReplay: true });

  const current = await http
    .get(`/wagering/transactions/${failed.body.transactionId}`)
    .expect(200);
  expect(current.body).toMatchObject({
    status: 'FAILED',
    failureCode: 'PROCESSING_FAILED',
  });
  const reconciliation = await http
    .post(`/wallets/${walletId}/reconciliation`)
    .expect(200);
  expect(reconciliation.body).toMatchObject({
    storedBalance: money('100.00'),
    calculatedBalance: money('100.00'),
    consistent: true,
    checkedEntries: 1,
  });
  expect(
    await em.execute(
      'SELECT event_type FROM outbox_messages WHERE aggregate_id = ?',
      [failed.body.transactionId],
    ),
  ).toEqual([{ event_type: 'WagerTransactionFailed' }]);
});

it('maps exhausted SQL retries to a retryable 503 and reports discrepancies without repair', async () => {
  const http = request(app!.getHttpServer());
  const playerId = randomUUID();
  const opened = await http
    .post('/wallets')
    .send({ playerId, initialBalance: money('100.00') })
    .expect(201);
  const walletId: string = opened.body.id;

  await using orm = await MikroORM.init(
    postgresConfig(container!.getConnectionUri()),
  );
  const em = orm.em.fork();
  await em.execute(
    `CREATE FUNCTION integration_break_wallet() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated serialization failure' USING ERRCODE = '40001'; END; $$`,
  );
  await em.execute(
    `CREATE TRIGGER integration_break_wallet BEFORE UPDATE ON wallets FOR EACH STATEMENT EXECUTE FUNCTION integration_break_wallet()`,
  );

  const submit = () =>
    http
      .post('/wagering/transactions')
      .set('Idempotency-Key', playerId)
      .send({
        playerId,
        walletId,
        providerId: 'provider',
        gameId: 'game',
        roundId: 'round',
        externalTransactionId: playerId,
        kind: 'BET',
        money: money('20.00'),
      });

  try {
    await submit().expect(503, {
      failureCode: 'TEMPORARILY_UNAVAILABLE',
      retryable: true,
    });
  } finally {
    await em.execute('DROP TRIGGER integration_break_wallet ON wallets');
    await em.execute('DROP FUNCTION integration_break_wallet()');
  }

  const submitted = await submit().expect(200);
  expect(submitted.body.idempotentReplay).toBe(false);

  const reconciled = await http
    .post(`/wallets/${walletId}/reconciliation`)
    .expect(200);
  expect(reconciled.body).toMatchObject({
    calculatedBalance: money('80.00'),
    storedBalance: money('80.00'),
    consistent: true,
  });

  await em.execute('UPDATE wallets SET balance = 81.00 WHERE id = ?', [
    walletId,
  ]);
  const mismatch = await http
    .post(`/wallets/${walletId}/reconciliation`)
    .expect(200);
  expect(mismatch.body).toMatchObject({
    calculatedBalance: money('80.00'),
    storedBalance: money('81.00'),
    difference: money('1.00'),
    consistent: false,
  });
  const metrics = await http.get('/metrics').expect(200);
  expect(metrics.text).toContain('wager_reconciliation_mismatches_total 1');

  const unchanged = await http.get(`/wallets/${walletId}`).expect(200);
  expect(unchanged.body.balance).toEqual(money('81.00'));
});

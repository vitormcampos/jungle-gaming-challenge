import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/postgresql';
import { ConfigService } from '@nestjs/config';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from 'testcontainers';
import { postgresConfig } from '../db/postgres.config.js';
import { validateEnvironment } from '../src/config/environment.js';
import { waitFor } from './fixtures/wait-for.js';
import { WagerQueues } from '../src/wagering/infrastructure/sqs/wager-queues.js';

interface ProcessMessage {
  type: string;
  port?: number;
  queueUrl?: string;
}

interface ManagedProcess {
  child: ChildProcessByStdio<null, Readable, Readable>;
  endpoint: string;
  commandQueueUrl: string;
  stderrText: () => string;
}

let postgres: StartedPostgreSqlContainer | undefined;
let ministack: StartedTestContainer | undefined;
let orm: MikroORM;
let queues: WagerQueues;
let databaseUrl: string;
let sqsEndpoint: string;
const workers: ManagedProcess[] = [];
const money = (amount: string) => ({ amount, currency: 'BRL' });

beforeAll(async () => {
  postgres = await new PostgreSqlContainer('postgres:16-alpine').start();
  ministack = await new GenericContainer('ministackorg/ministack:1.5.45')
    .withEnvironment({ SERVICES: 'sqs', PERSIST_STATE: '0' })
    .withExposedPorts(4566)
    .withWaitStrategy(Wait.forHttp('/_ministack/ready', 4566))
    .start();

  databaseUrl = postgres.getConnectionUri();
  sqsEndpoint = `http://${ministack.getHost()}:${ministack.getMappedPort(4566)}`;
  orm = await MikroORM.init(postgresConfig(databaseUrl));
  await orm.migrator.up();

  const environment = validateEnvironment({
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    AWS_REGION: 'us-east-1',
    AWS_ENDPOINT_URL: sqsEndpoint,
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
  });
  queues = new WagerQueues(new ConfigService(environment));
  await Promise.all([
    queues.commandUrl(),
    queues.deadLetterUrl(),
    queues.eventUrl(),
  ]);

  for (let index = 0; index < 3; index++)
    workers.push(await startApplicationProcess());
});

afterAll(async () => {
  await Promise.all(workers.map((worker) => stopProcess(worker)));
  queues?.onApplicationShutdown();
  try {
    await orm?.close();
  } finally {
    await Promise.all([postgres?.stop(), ministack?.stop()]);
  }
});

async function startApplicationProcess(
  options: {
    commandQueueName?: string;
    deadLetterQueueName?: string;
    pauseBeforeAck?: boolean;
    reportAck?: boolean;
  } = {},
): Promise<ManagedProcess> {
  const child = spawn('bun', ['run', 'test/fixtures/wager-process.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: '3000',
      DATABASE_URL: databaseUrl,
      AWS_REGION: 'us-east-1',
      AWS_ENDPOINT_URL: sqsEndpoint,
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'test',
      AWS_EC2_METADATA_DISABLED: 'true',
      WAGER_TRANSACTIONS_QUEUE_NAME:
        options.commandQueueName ?? 'wager-transactions.fifo',
      WAGER_TRANSACTIONS_DLQ_NAME:
        options.deadLetterQueueName ?? 'wager-transactions-dlq.fifo',
      WAGER_EVENTS_QUEUE_NAME: 'wager-events',
      WAGER_TEST_PAUSE_BEFORE_ACK: options.pauseBeforeAck ? '1' : '0',
      WAGER_TEST_REPORT_ACK: options.reportAck ? '1' : '0',
      REFERENCE_WORKER_INTERVAL_MS: '60000',
      REFERENCE_WORKER_BATCH_SIZE: '10',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4_000);
  });

  const ready = await waitForReady(child, () => stderr);
  if (!ready.port) throw new Error('Application process returned no port');
  if (!ready.queueUrl)
    throw new Error('Application process returned no queue URL');
  return {
    child,
    endpoint: `http://127.0.0.1:${ready.port}`,
    commandQueueUrl: ready.queueUrl,
    stderrText: () => stderr,
  };
}

function waitForReady(
  child: ChildProcessByStdio<null, Readable, Readable>,
  stderr: () => string,
): Promise<ProcessMessage> {
  const lines = createInterface({ input: child.stdout });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      lines.close();
      reject(
        new Error(`Application process startup timed out; stderr: ${stderr()}`),
      );
    }, 60_000);
    const onExit = (code: number | null) => {
      clearTimeout(timer);
      lines.close();
      reject(
        new Error(
          `Application process exited (${code}) before ready; stderr: ${stderr()}`,
        ),
      );
    };
    child.once('exit', onExit);
    lines.on('line', (line) => {
      let message: ProcessMessage;
      try {
        message = JSON.parse(line) as ProcessMessage;
      } catch {
        return;
      }
      if (message.type !== 'ready') return;
      clearTimeout(timer);
      child.off('exit', onExit);
      lines.close();
      resolve(message);
    });
  });
}

async function stopProcess(worker: ManagedProcess): Promise<void> {
  if (worker.child.exitCode !== null || worker.child.signalCode !== null)
    return;
  const exited = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.child.off('exit', onExit);
      reject(new Error('Application process did not stop'));
    }, 10_000);
    const onExit = () => {
      clearTimeout(timer);
      resolve();
    };
    worker.child.once('exit', onExit);
  });
  worker.child.kill('SIGTERM');
  try {
    await exited;
  } catch {
    const killed = waitForProcessExit(worker);
    worker.child.kill('SIGKILL');
    await killed;
  }
}

function waitForProcessExit(worker: ManagedProcess): Promise<void> {
  if (worker.child.exitCode !== null || worker.child.signalCode !== null)
    return Promise.resolve();
  return new Promise((resolve) => worker.child.once('exit', () => resolve()));
}

async function post(
  worker: ManagedProcess,
  path: string,
  body: object,
  headers: Record<string, string> = {},
) {
  const response = await fetch(`${worker.endpoint}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
    headers: response.headers,
  };
}

async function createWallet(worker: ManagedProcess, openingBalance = '100.00') {
  const result = await post(worker, '/wallets', {
    playerId: crypto.randomUUID(),
    initialBalance: money(openingBalance),
  });
  expect(result.status).toBe(201);
  expect(result.headers.get('x-correlation-id')).toBeTruthy();
  return {
    walletId: String(result.body.id),
    playerId: String(result.body.playerId),
  };
}

function wager(
  wallet: { walletId: string; playerId: string },
  externalTransactionId: string,
  amount: string,
) {
  return {
    walletId: wallet.walletId,
    providerId: 'process-integration',
    playerId: wallet.playerId,
    externalTransactionId,
    gameId: 'process-test',
    roundId: 'process-round',
    kind: 'BET',
    money: money(amount),
  };
}


async function financialState(walletId: string) {
  const [row] = await orm.em
    .fork()
    .execute<
      { balance: string; ledger: string; entries: number; version: string }[]
    >(
      `SELECT w.balance::text AS balance,
      coalesce(sum(CASE l.direction WHEN 'CREDIT' THEN l.amount ELSE -l.amount END), 0.00)::text AS ledger,
      count(l.id)::int AS entries, w.version::text AS version
     FROM wallets w LEFT JOIN wallet_ledger_entries l ON l.wallet_id = w.id
     WHERE w.id = ? GROUP BY w.id`,
      [walletId],
    );
  expect(row).toBeDefined();
  expect(row!.balance).toBe(row!.ledger);
  return row!;
}

it('uses three independent Nest processes for 50 duplicate HTTP submissions', async () => {
  expect(new Set(workers.map(({ child }) => child.pid)).size).toBe(3);
  const commandQueueUrl = await queues.commandUrl();
  expect(workers.map(({ commandQueueUrl }) => commandQueueUrl)).toEqual(
    workers.map(() => commandQueueUrl),
  );
  await Promise.all(
    workers.map(async (worker) => {
      const response = await fetch(`${worker.endpoint}/health/ready`);
      expect(response.status).toBe(200);
    }),
  );

  const wallet = await createWallet(workers[0]);
  const externalTransactionId = crypto.randomUUID();
  const command = wager(wallet, externalTransactionId, '80.00');
  const results = await Promise.all(
    Array.from({ length: 50 }, (_, index) =>
      post(workers[index % workers.length], '/wagering/transactions', command, {
        'Idempotency-Key': 'same-operation-across-processes',
      }),
    ),
  );

  expect(results.every((result) => result.status === 200)).toBe(true);
  expect(
    results.filter((result) => result.body.idempotentReplay === false),
  ).toHaveLength(1);
  expect(
    results.filter((result) => result.body.idempotentReplay === true),
  ).toHaveLength(49);

  const [counts] = await orm.em
    .fork()
    .execute<{ transactions: number; processed: number; debits: number }[]>(
      `SELECT count(*)::int AS transactions,
      count(*) FILTER (WHERE status = 'PROCESSED')::int AS processed,
      (SELECT count(*)::int FROM wallet_ledger_entries
       WHERE wallet_id = ? AND direction = 'DEBIT') AS debits
     FROM wager_transactions WHERE provider_id = ? AND external_transaction_id = ?`,
      [wallet.walletId, 'process-integration', externalTransactionId],
    );
  expect(counts).toEqual({ transactions: 1, processed: 1, debits: 1 });
  expect(await financialState(wallet.walletId)).toMatchObject({
    balance: '20.00',
    ledger: '20.00',
    entries: 2,
    version: '2',
  });
});

it('serializes distinct bets from different processes and keeps wallets independent', async () => {
  const contestedWallet = await createWallet(workers[0]);
  const contested = await Promise.all(
    [0, 1].map((index) => {
      const externalTransactionId = crypto.randomUUID();
      return post(
        workers[index],
        '/wagering/transactions',
        wager(contestedWallet, externalTransactionId, '80.00'),
        { 'Idempotency-Key': `contested-${index}-${externalTransactionId}` },
      );
    }),
  );
  expect(contested.map(({ status }) => status).sort((a, b) => a - b)).toEqual([
    200, 422,
  ]);
  const [contestedCounts] = await orm.em
    .fork()
    .execute<{ processed: number; rejected: number; debits: number }[]>(
      `SELECT count(*) FILTER (WHERE status = 'PROCESSED' AND kind <> 'OPENING')::int AS processed,
      count(*) FILTER (WHERE status = 'REJECTED')::int AS rejected,
      (SELECT count(*)::int FROM wallet_ledger_entries
       WHERE wallet_id = ? AND direction = 'DEBIT') AS debits
     FROM wager_transactions WHERE wallet_id = ?`,
      [contestedWallet.walletId, contestedWallet.walletId],
    );
  expect(contestedCounts).toEqual({ processed: 1, rejected: 1, debits: 1 });
  expect(await financialState(contestedWallet.walletId)).toMatchObject({
    balance: '20.00',
    ledger: '20.00',
    entries: 2,
    version: '2',
  });

  const wallets = await Promise.all(
    workers.map((worker) => createWallet(worker)),
  );
  const independent = await Promise.all(
    wallets.map((wallet, index) => {
      const externalTransactionId = crypto.randomUUID();
      return post(
        workers[index],
        '/wagering/transactions',
        wager(wallet, externalTransactionId, '80.00'),
        { 'Idempotency-Key': `independent-${externalTransactionId}` },
      );
    }),
  );
  expect(independent.map(({ status }) => status)).toEqual([200, 200, 200]);
  for (const wallet of wallets)
    expect(await financialState(wallet.walletId)).toMatchObject({
      balance: '20.00',
      ledger: '20.00',
      entries: 2,
      version: '2',
    });
});

it('recovers a committed SQS command after the consumer process dies before ACK', async () => {
  const queueSuffix = randomUUID().replaceAll('-', '');
  const queueName = `wager-crash-${queueSuffix}.fifo`;
  const deadLetterQueueName = `wager-crash-dlq-${queueSuffix}.fifo`;
  const crashing = await startApplicationProcess({
    commandQueueName: queueName,
    deadLetterQueueName,
    pauseBeforeAck: true,
  });
  workers.push(crashing);

  let restarted: ManagedProcess | undefined;
  try {
    const wallet = await createWallet(workers[0]);
    const messageId = randomUUID();
    const externalTransactionId = randomUUID();
    const messageBody = JSON.stringify({
      messageId,
      type: 'WagerTransactionRequested',
      occurredAt: new Date().toISOString(),
      data: {
        ...wager(wallet, externalTransactionId, '80.00'),
        idempotencyKey: `crash-recovery-${messageId}`,
      },
    });
    await queues.client.send(
      new SendMessageCommand({
        QueueUrl: crashing.commandQueueUrl,
        MessageBody: messageBody,
        MessageGroupId: wallet.walletId,
        MessageDeduplicationId: messageId,
      }),
    );

    const markerPrefix = 'WAGER_TEST_BEFORE_ACK';
    await waitFor(() => expect(crashing.stderrText()).toContain(markerPrefix), {
      timeout: 20_000,
      interval: 100,
    });

    const crashed = waitForProcessExit(crashing);
    crashing.child.kill('SIGKILL');
    await crashed;
    expect(crashing.child.signalCode).toBe('SIGKILL');

    expect(await financialState(wallet.walletId)).toMatchObject({
      balance: '20.00',
      ledger: '20.00',
      entries: 2,
      version: '2',
    });
    const [committed] = await orm.em
      .fork()
      .execute<{ wagers: number; debits: number; inbox: number }[]>(
        `SELECT count(*)::int AS wagers,
        (SELECT count(*)::int FROM wallet_ledger_entries WHERE wallet_id = ? AND direction = 'DEBIT') AS debits,
        (SELECT count(*)::int FROM inbox_messages WHERE consumer_name = 'wager-transactions-v1' AND message_id = ?) AS inbox
       FROM wager_transactions WHERE provider_id = 'process-integration' AND external_transaction_id = ?`,
        [wallet.walletId, messageId, externalTransactionId],
      );
    expect(committed).toEqual({ wagers: 1, debits: 1, inbox: 1 });

    restarted = await startApplicationProcess({
      commandQueueName: queueName,
      deadLetterQueueName,
      reportAck: true,
    });
    workers.push(restarted);
    // The test fixture reduces the receive visibility to five seconds so the
    // exact unacknowledged FIFO message is redelivered after the process dies.
    await waitFor(
      () => expect(restarted!.stderrText()).toContain('WAGER_TEST_ACKED'),
      { timeout: 20_000, interval: 100 },
    );

    expect(await financialState(wallet.walletId)).toMatchObject({
      balance: '20.00',
      ledger: '20.00',
      entries: 2,
      version: '2',
    });
    const [recovered] = await orm.em
      .fork()
      .execute<{ wagers: number; debits: number; inbox: number }[]>(
        `SELECT count(*)::int AS wagers,
        (SELECT count(*)::int FROM wallet_ledger_entries WHERE wallet_id = ? AND direction = 'DEBIT') AS debits,
        (SELECT count(*)::int FROM inbox_messages WHERE consumer_name = 'wager-transactions-v1' AND message_id = ?) AS inbox
       FROM wager_transactions WHERE provider_id = 'process-integration' AND external_transaction_id = ?`,
        [wallet.walletId, messageId, externalTransactionId],
      );
    expect(recovered).toEqual({ wagers: 1, debits: 1, inbox: 1 });
  } finally {
    if (
      crashing.child.exitCode === null &&
      crashing.child.signalCode === null
    ) {
      const killed = waitForProcessExit(crashing);
      crashing.child.kill('SIGKILL');
      await killed;
    }
    if (restarted) await stopProcess(restarted);
  }
});

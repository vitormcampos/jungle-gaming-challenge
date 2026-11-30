import { MikroORM } from '@mikro-orm/postgresql';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { CreateWallet } from '../src/wagering/application/create-wallet.js';
import { ProcessWagerTransaction } from '../src/wagering/application/process-wager-transaction.js';
import { RecoverPendingReference } from '../src/wagering/application/recover-pending-reference.js';
import { MikroWageringPersistence } from '../src/wagering/infrastructure/persistence/mikro-wagering-persistence.js';
import { stubWagerMetrics } from './fixtures/wager-metrics.js';
import type { ProcessWagerCommand } from '../src/wagering/application/wagering.types.js';
import { LedgerRecord } from '../src/wagering/infrastructure/persistence/entities/ledger-record.entity.js';
import { OutboxRecord } from '../src/wagering/infrastructure/persistence/entities/outbox-record.entity.js';
import { WagerKey } from '../src/wagering/infrastructure/persistence/entities/wager-key.entity.js';
import { WagerRecord } from '../src/wagering/infrastructure/persistence/entities/wager-record.entity.js';
import { WalletRecord } from '../src/wagering/infrastructure/persistence/entities/wallet-record.entity.js';
import { PendingReferenceClaimRepository } from '../src/wagering/infrastructure/persistence/pending-reference-claim.repository.js';
import { postgresConfig } from '../db/postgres.config.js';
import { validateEnvironment } from '../src/config/environment.js';
import { PendingReferenceRecoveryService } from '../src/wagering/tasks/pending-reference-recovery.service.js';

const metrics = stubWagerMetrics();
const connect = (url: string) => MikroORM.init(postgresConfig(url));

let container: StartedPostgreSqlContainer | undefined;
const instances: Awaited<ReturnType<typeof connect>>[] = [];

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  for (let i = 0; i < 3; i++) {
    instances.push(await connect(container.getConnectionUri()));
  }

  await instances[0].migrator.up();
});

afterAll(async () => {
  try {
    await Promise.all(instances.map((instance) => instance.close()));
  } finally {
    await container?.stop();
  }
});

const money = (amount: string) => ({ amount, currency: 'BRL' });

const createWallet = (
  amount: string,
  playerId = crypto.randomUUID().toString(),
) =>
  new CreateWallet(
    new MikroWageringPersistence(instances[0].em, metrics),
    metrics,
  ).execute({
    playerId,
    openingBalance: money(amount),
  });

const processWager = (command: ProcessWagerCommand, instance = 0) =>
  new ProcessWagerTransaction(
    new MikroWageringPersistence(instances[instance].em, metrics),
    metrics,
  ).execute(command);

const referenceWorker = (instance = 0) =>
  new PendingReferenceRecoveryService(
    new PendingReferenceClaimRepository(instances[instance].em),
    new RecoverPendingReference(
      new MikroWageringPersistence(instances[instance].em, metrics),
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

async function isolateOtherPendingReferences(
  em: ReturnType<(typeof instances)[number]['em']['fork']>,
  exceptId: string,
  now: Date,
) {
  await em.execute(
    `UPDATE wager_transactions
     SET reference_next_attempt_at = ?, reference_expires_at = ?,
       reference_lease_token = NULL, reference_lease_until = NULL
     WHERE status = 'PENDING_REFERENCE' AND id <> ?`,
    [
      new Date(now.getTime() + 48 * 60 * 60 * 1_000),
      new Date(now.getTime() + 72 * 60 * 60 * 1_000),
      exceptId,
    ],
  );
}

function command(
  wallet: { walletId: string; playerId: string },
  overrides: Partial<ProcessWagerCommand> = {},
): ProcessWagerCommand {
  const externalTransactionId = crypto.randomUUID();

  return {
    walletId: wallet.walletId,
    playerId: wallet.playerId,
    providerId: 'provider',
    externalTransactionId,
    idempotencyKey: externalTransactionId,
    gameId: 'game',
    roundId: 'round',
    kind: 'BET',
    money: money('20.00'),
    ...overrides,
  };
}

async function reconciled(
  walletId: string,
  expectedBalance: string,
  expectedEntries: number,
  version: bigint,
) {
  const em = instances[0].em.fork();
  const wallet = await em.findOneOrFail(WalletRecord, walletId);
  const [ledger] = await em.execute<{ balance: string; entries: number }[]>(
    `SELECT coalesce(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END), 0.00)::text AS balance,
     count(*)::int AS entries FROM wallet_ledger_entries WHERE wallet_id = ?`,
    [walletId],
  );

  expect(wallet.balance).toBe(expectedBalance);
  expect(wallet.version).toBe(version);
  expect(ledger).toEqual({ balance: wallet.balance, entries: expectedEntries });
}

it('opens wallets atomically, with a credit only for positive opening balances', async () => {
  const wallet = await createWallet('100.00');
  const zero = await createWallet('0.00');

  await reconciled(wallet.walletId, '100.00', 1, 1n);
  await reconciled(zero.walletId, '0.00', 0, 1n);

  const em = instances[0].em.fork();
  expect(await em.count(WagerRecord, { walletId: zero.walletId })).toBe(0);
  const opening = await em.findOneOrFail(WagerRecord, {
    walletId: wallet.walletId,
    kind: 'OPENING',
  });
  expect(opening.status).toBe('PROCESSED');
  expect(
    await em.count(OutboxRecord, {
      aggregateId: { $in: [opening.id, wallet.walletId] },
    }),
  ).toBe(2);

  const entry = await em.findOneOrFail(LedgerRecord, {
    walletId: wallet.walletId,
  });
  const duplicateSql = `INSERT INTO wallet_ledger_entries SELECT ?, wallet_id, transaction_id, direction,
    currency, amount, balance_before, balance_after, created_at FROM wallet_ledger_entries WHERE id = ?`;
  await expect(
    em.execute(duplicateSql, [crypto.randomUUID(), entry.id]),
  ).rejects.toMatchObject({ code: '23505' });
  await expect(
    em.execute(
      `INSERT INTO wallet_ledger_entries SELECT ?, wallet_id, ?, direction,
    currency, amount, balance_before, balance_after, created_at FROM wallet_ledger_entries WHERE id = ?`,
      [crypto.randomUUID(), crypto.randomUUID(), entry.id],
    ),
  ).rejects.toMatchObject({ code: '23503' });
});

it('rejects out-of-range input and persists balance overflow as a business rejection', async () => {
  const playerId = crypto.randomUUID();
  const overLimit = '1000000000000000000.00';
  const em = instances[0].em.fork();
  await expect(createWallet(overLimit, playerId)).rejects.toMatchObject({
    failureCode: 'AMOUNT_OUT_OF_RANGE',
  });
  expect(await em.count(WalletRecord, { playerId })).toBe(0);

  const wallet = await createWallet('999999999999999999.98', playerId);
  const oversized = command(wallet, { kind: 'WIN', money: money(overLimit) });
  await expect(processWager(oversized)).rejects.toMatchObject({
    failureCode: 'AMOUNT_OUT_OF_RANGE',
  });
  expect(
    await em.count(WagerKey, {
      providerId: oversized.providerId,
      idempotencyKey: oversized.idempotencyKey,
    }),
  ).toBe(0);
  expect(await em.count(WagerRecord, { walletId: wallet.walletId })).toBe(1);

  const credit = command(wallet, { kind: 'WIN', money: money('0.01') });
  const maximum = money('999999999999999999.99');
  await expect(processWager(credit)).resolves.toMatchObject({
    status: 'PROCESSED',
    balance: maximum,
  });

  const overflow = command(wallet, { kind: 'WIN', money: money('0.01') });
  const result = await processWager(overflow);
  expect(result).toMatchObject({
    status: 'REJECTED',
    failureCode: 'BALANCE_LIMIT_EXCEEDED',
    balance: maximum,
  });
  expect(
    await em.count(OutboxRecord, {
      aggregateId: result.transactionId,
      eventType: 'WagerTransactionRejected',
    }),
  ).toBe(1);
  expect(
    await em.count(OutboxRecord, {
      aggregateId: wallet.walletId,
      eventType: 'WalletBalanceChanged',
    }),
  ).toBe(2);
  await expect(processWager(overflow)).resolves.toEqual({
    ...result,
    idempotentReplay: true,
  });
  await reconciled(wallet.walletId, maximum.amount, 2, 2n);
});

it('maps conflicting wallet creation across independent connections', async () => {
  const playerId = crypto.randomUUID();
  const results = await Promise.allSettled(
    instances.map(({ em }) =>
      new CreateWallet(
        new MikroWageringPersistence(em, metrics),
        metrics,
      ).execute({
        playerId,
        openingBalance: money('10.00'),
      }),
    ),
  );

  const successes = results.filter((result) => result.status === 'fulfilled');
  expect(successes).toHaveLength(1);
  for (const result of results)
    if (result.status === 'rejected')
      expect(result.reason).toMatchObject({
        failureCode: 'WALLET_ALREADY_EXISTS',
      });
  await reconciled(successes[0].value.walletId, '10.00', 1, 1n);
});

it('deduplicates 50 simultaneous bets and replays the original balance across providers of the use case', async () => {
  const wallet = await createWallet('100.00');
  const bet = command(wallet);
  const results = await Promise.all(
    Array.from({ length: 50 }, (_, i) => processWager(bet, i % 3)),
  );

  expect(results.filter((result) => !result.idempotentReplay)).toHaveLength(1);
  expect(new Set(results.map((result) => result.transactionId)).size).toBe(1);
  await reconciled(wallet.walletId, '80.00', 2, 2n);

  const original = results[0];
  const em = instances[0].em.fork();
  expect(await em.count(WagerRecord, { walletId: wallet.walletId })).toBe(2);
  expect(
    await em.count(OutboxRecord, {
      aggregateId: original.transactionId,
      eventType: 'WagerTransactionProcessed',
    }),
  ).toBe(1);

  await processWager(command(wallet, { kind: 'WIN', money: money('5.00') }));
  await expect(processWager(bet)).resolves.toEqual({
    ...original,
    balance: money('80.00'),
    idempotentReplay: true,
  });
  const alias = { ...bet, idempotencyKey: 'alias-' + bet.idempotencyKey };
  await expect(processWager(alias)).resolves.toMatchObject({
    transactionId: original.transactionId,
    idempotentReplay: true,
  });
  await expect(
    processWager({
      ...alias,
      externalTransactionId: 'different-' + bet.externalTransactionId,
    }),
  ).rejects.toMatchObject({ failureCode: 'TRANSACTION_ID_CONFLICT' });
  await expect(
    processWager({
      ...bet,
      idempotencyKey: 'other-' + bet.idempotencyKey,
      money: money('21.00'),
    }),
  ).rejects.toMatchObject({ failureCode: 'TRANSACTION_ID_CONFLICT' });
  await reconciled(wallet.walletId, '85.00', 3, 3n);
});

it('resolves unique-key collisions across wallets after rollback', async () => {
  const wallets = await Promise.all([
    createWallet('100.00'),
    createWallet('100.00'),
  ]);
  const idempotencyKey = crypto.randomUUID();
  const results = await Promise.allSettled(
    wallets.map((wallet, i) =>
      processWager(command(wallet, { idempotencyKey }), i),
    ),
  );
  expect(
    results.filter((result) => result.status === 'fulfilled'),
  ).toHaveLength(1);

  for (const [i, result] of results.entries()) {
    if (result.status === 'rejected')
      expect(result.reason).toMatchObject({
        failureCode: 'TRANSACTION_ID_CONFLICT',
      });
    await reconciled(
      wallets[i].walletId,
      result.status === 'fulfilled' ? '80.00' : '100.00',
      result.status === 'fulfilled' ? 2 : 1,
      result.status === 'fulfilled' ? 2n : 1n,
    );
  }
});

it('rejects one of two competing debits; LOSS records a result without changing the ledger', async () => {
  const wallet = await createWallet('100.00');
  const bets = await Promise.all(
    [0, 1].map((i) =>
      processWager(command(wallet, { money: money('80.00') }), i),
    ),
  );
  expect(bets.map((result) => result.status).sort()).toEqual([
    'PROCESSED',
    'REJECTED',
  ]);
  expect(bets.find((result) => result.status === 'REJECTED')).toMatchObject({
    failureCode: 'INSUFFICIENT_FUNDS',
    balance: money('20.00'),
  });

  const loss = await processWager(command(wallet, { kind: 'LOSS' }));
  expect(loss.status).toBe('PROCESSED');
  const em = instances[0].em.fork();
  expect(
    await em.count(OutboxRecord, { aggregateId: loss.transactionId }),
  ).toBe(1);
  expect(
    await em.count(OutboxRecord, {
      aggregateId: wallet.walletId,
      eventType: 'WalletBalanceChanged',
    }),
  ).toBe(2);
  await reconciled(wallet.walletId, '20.00', 2, 2n);
});

it('processes another wallet while the first wallet row is locked', async () => {
  const [first, second] = await Promise.all([
    createWallet('100.00'),
    createWallet('100.00'),
  ]);
  const locker = instances[0].em.fork();
  await locker.begin();
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await locker.execute('SELECT id FROM wallets WHERE id = ? FOR UPDATE', [
      first.walletId,
    ]);
    await Promise.race([
      processWager(command(second), 1).then((result) =>
        expect(result.status).toBe('PROCESSED'),
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Other wallet was blocked')),
          5_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await locker.rollback();
  }

  await reconciled(first.walletId, '100.00', 1, 1n);
  await reconciled(second.walletId, '80.00', 2, 2n);
});

it('records pending references and applies valid reversals once per kind', async () => {
  const wallet = await createWallet('100.00');
  const pending = await processWager(
    command(wallet, {
      kind: 'REFUND',
      referenceExternalTransactionId: 'future-' + wallet.walletId,
    }),
  );
  expect(pending.status).toBe('PENDING_REFERENCE');
  const em = instances[0].em.fork();
  expect(
    await em.count(OutboxRecord, {
      aggregateId: pending.transactionId,
      eventType: 'WagerTransactionPendingReference',
    }),
  ).toBe(1);
  await reconciled(wallet.walletId, '100.00', 1, 1n);

  const bet = command(wallet);
  await processWager(bet);
  const refund = command(wallet, {
    kind: 'REFUND',
    referenceExternalTransactionId: bet.externalTransactionId,
  });
  await expect(processWager(refund)).resolves.toMatchObject({
    status: 'PROCESSED',
  });
  await expect(
    processWager(
      command(wallet, {
        kind: 'REFUND',
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    ),
  ).resolves.toMatchObject({
    status: 'REJECTED',
    failureCode: 'REVERSAL_ALREADY_APPLIED',
  });
  await expect(
    processWager(
      command(wallet, {
        kind: 'ROLLBACK',
        referenceExternalTransactionId: refund.externalTransactionId,
      }),
    ),
  ).resolves.toMatchObject({ status: 'PROCESSED' });
  await reconciled(wallet.walletId, '80.00', 4, 4n);
});

it('recovers an out-of-order refund exactly once across competing workers', async () => {
  const wallet = await createWallet('100.00');
  const referenceExternalTransactionId = 'late-bet-' + crypto.randomUUID();
  const refund = command(wallet, {
    kind: 'REFUND',
    externalTransactionId: 'late-refund-' + crypto.randomUUID(),
    referenceExternalTransactionId,
    money: money('20.00'),
  });
  const pending = await processWager(refund);
  const bet = command(wallet, {
    externalTransactionId: referenceExternalTransactionId,
    money: money('20.00'),
  });
  const processedBet = await processWager(bet);

  const em = instances[0].em.fork();
  const pendingRow = await em.findOneOrFail(WagerRecord, pending.transactionId);
  const due = pendingRow.referenceNextAttemptAt!;
  await isolateOtherPendingReferences(em, pending.transactionId, due);
  const claimed = await Promise.all([
    referenceWorker(0).processDue(due),
    referenceWorker(1).processDue(due),
    referenceWorker(2).processDue(due),
  ]);
  expect(claimed.reduce((total, count) => total + count, 0)).toBe(1);

  em.clear();
  const recovered = await em.findOneOrFail(WagerRecord, pending.transactionId);
  expect(recovered).toMatchObject({
    status: 'PROCESSED',
    referenceTransactionId: processedBet.transactionId,
    referenceAttempts: 1,
    referenceNextAttemptAt: null,
    referenceLeaseToken: null,
    referenceLeaseUntil: null,
    responseSnapshot: expect.objectContaining({ status: 'PENDING_REFERENCE' }),
  });
  expect(
    await em.count(OutboxRecord, {
      aggregateId: pending.transactionId,
      eventType: 'WagerTransactionProcessed',
    }),
  ).toBe(1);
  await reconciled(wallet.walletId, '100.00', 3, 3n);
  await expect(processWager(refund)).resolves.toMatchObject({
    status: 'PENDING_REFERENCE',
    idempotentReplay: true,
  });
});

it('backs off missing references and emits one rejection when attempts are exhausted', async () => {
  const wallet = await createWallet('100.00');
  const missing = command(wallet, {
    kind: 'ROLLBACK',
    referenceExternalTransactionId: 'never-arrives-' + crypto.randomUUID(),
  });
  const pending = await processWager(missing);
  const em = instances[0].em.fork();
  let row = await em.findOneOrFail(WagerRecord, pending.transactionId);
  let due = row.referenceNextAttemptAt!;
  await isolateOtherPendingReferences(em, pending.transactionId, due);

  for (let attempt = 1; attempt <= 20; attempt++) {
    expect(await referenceWorker(attempt % 3).processDue(due)).toBe(1);
    em.clear();
    row = await em.findOneOrFail(WagerRecord, pending.transactionId);
    expect(row.referenceAttempts).toBe(attempt);
    if (attempt < 20) {
      expect(row.status).toBe('PENDING_REFERENCE');
      expect(row.referenceNextAttemptAt!.getTime()).toBeGreaterThan(
        due.getTime(),
      );
      due = row.referenceNextAttemptAt!;
    }
  }

  expect(row).toMatchObject({
    status: 'REJECTED',
    failureCode: 'REFERENCE_NOT_FOUND',
    referenceNextAttemptAt: null,
    referenceLeaseToken: null,
    referenceLeaseUntil: null,
  });
  expect(
    await em.count(OutboxRecord, {
      aggregateId: pending.transactionId,
      eventType: 'WagerTransactionRejected',
    }),
  ).toBe(1);
  await reconciled(wallet.walletId, '100.00', 1, 1n);

  const ttlWallet = await createWallet('0.00');
  const expiring = command(ttlWallet, {
    kind: 'REFUND',
    referenceExternalTransactionId: 'expired-' + crypto.randomUUID(),
  });
  const expiringResult = await processWager(expiring);
  const ttlEm = instances[0].em.fork();
  const expiringRow = await ttlEm.findOneOrFail(
    WagerRecord,
    expiringResult.transactionId,
  );
  const expiresAt = expiringRow.referenceNextAttemptAt!;
  await isolateOtherPendingReferences(
    ttlEm,
    expiringResult.transactionId,
    expiresAt,
  );
  await ttlEm.execute(
    'UPDATE wager_transactions SET reference_expires_at = ?, reference_next_attempt_at = ? WHERE id = ?',
    [
      new Date(expiresAt.getTime() - 1),
      new Date(expiresAt.getTime() + 48 * 60 * 60 * 1_000),
      expiringResult.transactionId,
    ],
  );
  await referenceWorker().processDue(expiresAt);
  const expired = await instances[0].em
    .fork()
    .findOneOrFail(WagerRecord, expiringResult.transactionId);
  expect(expired).toMatchObject({
    status: 'REJECTED',
    failureCode: 'REFERENCE_NOT_FOUND',
    referenceAttempts: 1,
  });
  await reconciled(ttlWallet.walletId, '0.00', 0, 1n);
});

it('rejects incompatible late references and rollbacks that would overdraw', async () => {
  const [owner, other] = await Promise.all([
    createWallet('100.00'),
    createWallet('100.00'),
  ]);
  const incompatible = command(owner, {
    kind: 'REFUND',
    referenceExternalTransactionId: 'foreign-bet',
    money: money('20.00'),
  });
  const waiting = await processWager(incompatible);
  const foreignBet = command(other, {
    externalTransactionId: 'foreign-bet',
    money: money('20.00'),
  });
  await processWager(foreignBet);
  const ownerEm = instances[0].em.fork();
  const ownerRow = await ownerEm.findOneOrFail(
    WagerRecord,
    waiting.transactionId,
  );
  await isolateOtherPendingReferences(
    ownerEm,
    waiting.transactionId,
    ownerRow.referenceNextAttemptAt!,
  );
  await referenceWorker().processDue(ownerRow.referenceNextAttemptAt!);
  await expect(
    instances[0].em.fork().findOneOrFail(WagerRecord, waiting.transactionId),
  ).resolves.toMatchObject({
    status: 'REJECTED',
    failureCode: 'WALLET_PLAYER_MISMATCH',
  });
  await reconciled(owner.walletId, '100.00', 1, 1n);

  const wallet = await createWallet('20.00');
  const winId = 'late-win-' + crypto.randomUUID();
  const rollback = command(wallet, {
    kind: 'ROLLBACK',
    referenceExternalTransactionId: winId,
    money: money('20.00'),
  });
  const pendingRollback = await processWager(rollback);
  const win = command(wallet, {
    kind: 'WIN',
    externalTransactionId: winId,
    money: money('20.00'),
  });
  await processWager(win);
  await processWager(command(wallet, { money: money('30.00') }));

  const rollbackEm = instances[0].em.fork();
  const rollbackRow = await rollbackEm.findOneOrFail(
    WagerRecord,
    pendingRollback.transactionId,
  );
  await isolateOtherPendingReferences(
    rollbackEm,
    pendingRollback.transactionId,
    rollbackRow.referenceNextAttemptAt!,
  );
  await referenceWorker().processDue(rollbackRow.referenceNextAttemptAt!);
  const rejected = await instances[0].em
    .fork()
    .findOneOrFail(WagerRecord, pendingRollback.transactionId);
  expect(rejected).toMatchObject({
    status: 'REJECTED',
    failureCode: 'REVERSAL_WOULD_OVERDRAW',
  });
  await reconciled(wallet.walletId, '10.00', 3, 3n);
});

it('does not consume a reference attempt when its transaction rolls back', async () => {
  const wallet = await createWallet('100.00');
  const referenceExternalTransactionId = 'retryable-bet-' + crypto.randomUUID();
  const refund = command(wallet, {
    kind: 'REFUND',
    referenceExternalTransactionId,
    money: money('20.00'),
  });
  const pending = await processWager(refund);
  const bet = command(wallet, {
    externalTransactionId: referenceExternalTransactionId,
    money: money('20.00'),
  });
  await processWager(bet);

  const em = instances[0].em.fork();
  const row = await em.findOneOrFail(WagerRecord, pending.transactionId);
  const due = row.referenceNextAttemptAt!;
  await isolateOtherPendingReferences(em, pending.transactionId, due);
  await em.execute(`CREATE FUNCTION fail_reference_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'temporary reference outbox failure'; END $$`);
  await em.execute(`CREATE TRIGGER fail_reference_outbox BEFORE INSERT ON outbox_messages
    FOR EACH STATEMENT EXECUTE FUNCTION fail_reference_outbox()`);

  try {
    await expect(referenceWorker().processDue(due)).resolves.toBe(1);
  } finally {
    await em.execute('DROP TRIGGER fail_reference_outbox ON outbox_messages');
    await em.execute('DROP FUNCTION fail_reference_outbox()');
  }

  em.clear();
  let unchanged = await em.findOneOrFail(WagerRecord, pending.transactionId);
  expect(unchanged).toMatchObject({
    status: 'PENDING_REFERENCE',
    referenceAttempts: 0,
  });
  await reconciled(wallet.walletId, '80.00', 2, 2n);

  await em.execute(
    'UPDATE wager_transactions SET reference_lease_until = ? WHERE id = ?',
    [new Date(due.getTime() - 1), pending.transactionId],
  );
  await referenceWorker().processDue(due);
  em.clear();
  unchanged = await em.findOneOrFail(WagerRecord, pending.transactionId);
  expect(unchanged).toMatchObject({
    status: 'PROCESSED',
    referenceAttempts: 1,
  });
  await reconciled(wallet.walletId, '100.00', 3, 3n);
});

it('audits a permanent reference-recovery failure while preserving the accepted replay snapshot', async () => {
  const wallet = await createWallet('100.00');
  const referenceId = crypto.randomUUID();
  const refund = command(wallet, {
    kind: 'REFUND',
    referenceExternalTransactionId: referenceId,
  });
  const accepted = await processWager(refund);
  await processWager(command(wallet, { externalTransactionId: referenceId }));
  const em = instances[0].em.fork();
  const pending = await em.findOneOrFail(WagerRecord, accepted.transactionId);
  const due = pending.referenceNextAttemptAt!;
  await isolateOtherPendingReferences(em, accepted.transactionId, due);
  await em.execute(`CREATE FUNCTION fail_permanent_reference() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'permanent reference storage failure' USING ERRCODE = '22001'; END $$`);
  await em.execute(
    `CREATE TRIGGER fail_permanent_reference BEFORE INSERT ON wallet_ledger_entries FOR EACH ROW EXECUTE FUNCTION fail_permanent_reference()`,
  );
  try {
    expect(await referenceWorker().processDue(due)).toBe(1);
  } finally {
    await em.execute(
      'DROP TRIGGER fail_permanent_reference ON wallet_ledger_entries',
    );
    await em.execute('DROP FUNCTION fail_permanent_reference()');
  }
  const current = await instances[0].em
    .fork()
    .findOneOrFail(WagerRecord, accepted.transactionId);
  expect(current).toMatchObject({
    status: 'FAILED',
    failureCode: 'PROCESSING_FAILED',
    referenceAttempts: 1,
    responseSnapshot: { status: 'PENDING_REFERENCE' },
  });
  await expect(processWager(refund)).resolves.toEqual({
    ...accepted,
    idempotentReplay: true,
  });
  expect(
    await em.count(OutboxRecord, {
      aggregateId: accepted.transactionId,
      eventType: 'WagerTransactionFailed',
    }),
  ).toBe(1);
  expect(
    await em.count(LedgerRecord, { transactionId: accepted.transactionId }),
  ).toBe(0);
  await reconciled(wallet.walletId, '80.00', 2, 2n);
});

it('does not let an unrelated wallet reserve a reversal of the right wallet', async () => {
  const [owner, other] = await Promise.all([
    createWallet('100.00'),
    createWallet('100.00'),
  ]);
  const bet = command(owner);
  const reversal = {
    kind: 'REFUND',
    referenceExternalTransactionId: bet.externalTransactionId,
  } as const;
  await expect(
    processWager(command(other, reversal), 1),
  ).resolves.toMatchObject({ status: 'PENDING_REFERENCE' });

  await processWager(bet);
  await expect(processWager(command(owner, reversal))).resolves.toMatchObject({
    status: 'PROCESSED',
  });
  await reconciled(owner.walletId, '100.00', 3, 3n);
  await reconciled(other.walletId, '100.00', 1, 1n);
});

it('waits for a compatible pending target but rejects incompatible or terminal targets', async () => {
  const wallet = await createWallet('0.00');
  const bet = command(wallet);
  const refund = command(wallet, {
    kind: 'REFUND',
    referenceExternalTransactionId: bet.externalTransactionId,
  });
  const pending = await processWager(refund);
  expect(pending.status).toBe('PENDING_REFERENCE');

  const rollback = {
    kind: 'ROLLBACK',
    referenceExternalTransactionId: refund.externalTransactionId,
  } as const;
  await expect(
    processWager(command(wallet, { ...rollback, roundId: 'wrong-round' })),
  ).resolves.toMatchObject({
    status: 'REJECTED',
    failureCode: 'INVALID_REFERENCE',
  });

  const waiting = await processWager(command(wallet, rollback));
  expect(waiting.status).toBe('PENDING_REFERENCE');
  const em = instances[0].em.fork();
  expect(
    await em.findOneOrFail(WagerRecord, waiting.transactionId),
  ).toMatchObject({ referenceTransactionId: pending.transactionId });

  await expect(processWager(bet)).resolves.toMatchObject({
    status: 'REJECTED',
    failureCode: 'INSUFFICIENT_FUNDS',
  });
  await expect(
    processWager(
      command(wallet, {
        kind: 'ROLLBACK',
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    ),
  ).resolves.toMatchObject({
    status: 'REJECTED',
    failureCode: 'INVALID_REFERENCE',
  });
  await reconciled(wallet.walletId, '0.00', 0, 1n);
});

it('rejects mismatched wallet ownership, currency and reference without changing balance', async () => {
  const wallet = await createWallet('100.00');
  const bet = command(wallet);
  await processWager(bet);

  await expect(
    processWager(command(wallet, { playerId: 'wrong-player' })),
  ).resolves.toMatchObject({
    status: 'REJECTED',
    failureCode: 'WALLET_PLAYER_MISMATCH',
    balance: null,
  });
  await expect(
    processWager(
      command(wallet, { money: { amount: '20.00', currency: 'USD' } }),
    ),
  ).resolves.toMatchObject({
    status: 'REJECTED',
    failureCode: 'CURRENCY_MISMATCH',
  });
  await expect(
    processWager(
      command(wallet, {
        kind: 'REFUND',
        roundId: 'other-round',
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    ),
  ).resolves.toMatchObject({
    status: 'REJECTED',
    failureCode: 'INVALID_REFERENCE',
  });
  await reconciled(wallet.walletId, '80.00', 2, 2n);
});

it('retries the entire command after a PostgreSQL serialization error', async () => {
  const wallet = await createWallet('100.00');
  const em = instances[0].em.fork();
  await em.execute('CREATE SEQUENCE test_retry_sequence');
  await em.execute(`CREATE FUNCTION retry_test_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('test_retry_sequence') = 1 THEN
        RAISE EXCEPTION 'test serialization failure' USING ERRCODE = '40001';
      END IF;
      RETURN NEW;
    END $$`);
  await em.execute(`CREATE TRIGGER retry_test_outbox BEFORE INSERT ON outbox_messages
    FOR EACH ROW EXECUTE FUNCTION retry_test_outbox()`);

  try {
    const result = await processWager(command(wallet));
    expect(result.status).toBe('PROCESSED');
    expect(await em.count(WagerRecord, { walletId: wallet.walletId })).toBe(2);
    expect(
      await em.count(OutboxRecord, { aggregateId: result.transactionId }),
    ).toBe(1);
    await reconciled(wallet.walletId, '80.00', 2, 2n);
  } finally {
    await em.execute('DROP TRIGGER retry_test_outbox ON outbox_messages');
    await em.execute('DROP FUNCTION retry_test_outbox()');
    await em.execute('DROP SEQUENCE test_retry_sequence');
  }
});

it('rolls back the wager, balance, key and ledger when outbox insert fails', async () => {
  const wallet = await createWallet('100.00');
  const bet = command(wallet);
  const em = instances[0].em.fork();
  await em.execute(`CREATE FUNCTION fail_test_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test outbox failure'; END $$`);
  await em.execute(`CREATE TRIGGER fail_test_outbox BEFORE INSERT ON outbox_messages
    FOR EACH ROW EXECUTE FUNCTION fail_test_outbox()`);

  try {
    await expect(processWager(bet)).rejects.toMatchObject({
      name: 'PersistenceError',
      transient: false,
    });
    expect(await em.count(WagerRecord, { walletId: wallet.walletId })).toBe(1);
    expect(
      await em.count(WagerKey, {
        providerId: bet.providerId,
        idempotencyKey: bet.idempotencyKey,
      }),
    ).toBe(0);
    expect(await em.count(OutboxRecord, { aggregateId: wallet.walletId })).toBe(
      1,
    );
    await reconciled(wallet.walletId, '100.00', 1, 1n);
  } finally {
    await em.execute('DROP TRIGGER fail_test_outbox ON outbox_messages');
    await em.execute('DROP FUNCTION fail_test_outbox()');
  }
});

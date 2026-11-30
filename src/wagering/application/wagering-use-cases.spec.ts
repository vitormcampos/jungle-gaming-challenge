import { randomUUID } from 'node:crypto';
import { CreateWallet } from './create-wallet.js';
import { ProcessWagerTransaction } from './process-wager-transaction.js';
import { RecoverPendingReference } from './recover-pending-reference.js';
import { WageringQueries } from './wagering-queries.js';
import type {
  WageringPersistence,
  WageringTransaction,
  StoredWager,
} from './ports/wagering-persistence.js';
import type { WageringRead } from './ports/wagering-read.js';
import { PersistenceError } from './persistence-error.js';
import type { ProcessWagerCommand } from './wagering.types.js';
import { wagerPayloadHash } from './wager-payload-hash.js';
import { Wallet } from '../domain/entities/wallet.entity.js';
import { WagerTransaction } from '../domain/entities/wager-transaction.entity.js';
import { Money } from '../domain/value-objects/money.js';
import { stubWagerMetrics } from '../../../test/fixtures/wager-metrics.js';

const money = (amount: string) => ({ amount, currency: 'BRL' });
const now = new Date('2026-11-30T12:00:00Z');

function fixture() {
  const wallet = Wallet.open({
    id: randomUUID(),
    playerId: 'player',
    openingBalance: Money.from(money('100.00')),
  });
  const command: ProcessWagerCommand = {
    walletId: wallet.id,
    playerId: wallet.playerId,
    providerId: 'provider',
    externalTransactionId: randomUUID(),
    idempotencyKey: randomUUID(),
    gameId: 'game',
    roundId: 'round',
    kind: 'BET',
    money: money('20.00'),
  };
  const transaction = {
    wallets: {
      lock: vi
        .fn<WageringTransaction['wallets']['lock']>()
        .mockResolvedValue(wallet),
      insert: vi.fn(),
      changeBalance: vi.fn().mockResolvedValue(undefined),
    },
    wagers: {
      findByKey: vi
        .fn<WageringTransaction['wagers']['findByKey']>()
        .mockResolvedValue(null),
      findByExternalId: vi
        .fn<WageringTransaction['wagers']['findByExternalId']>()
        .mockResolvedValue(null),
      findActiveReversals: vi
        .fn<WageringTransaction['wagers']['findActiveReversals']>()
        .mockResolvedValue([]),
      bindKey: vi.fn(),
      insert: vi.fn(),
      lockPending: vi
        .fn<WageringTransaction['wagers']['lockPending']>()
        .mockResolvedValue(null),
      updatePending: vi.fn().mockResolvedValue(undefined),
    },
    inbox: {
      reserve: vi
        .fn<WageringTransaction['inbox']['reserve']>()
        .mockResolvedValue('INSERTED'),
    },
    ledger: { append: vi.fn() },
    outbox: { append: vi.fn() },
  } satisfies WageringTransaction;
  const persistence: WageringPersistence = {
    transaction: (work) => work(transaction),
  };
  const metrics = stubWagerMetrics();
  return {
    wallet,
    command,
    transaction,
    persistence,
    metrics,
    submit: new ProcessWagerTransaction(persistence, metrics),
    recover: new RecoverPendingReference(persistence, metrics),
    create: new CreateWallet(persistence, metrics),
  };
}
function stored(
  wager: WagerTransaction,
  overrides: Partial<StoredWager> = {},
): StoredWager {
  return {
    wager,
    payloadHash: null,
    responseSnapshot: null,
    referenceTransactionId: null,
    referenceAttempts: 0,
    referenceExpiresAt: new Date(now.getTime() + 60_000),
    ...overrides,
  };
}
function pending(f: ReturnType<typeof fixture>) {
  const wager = WagerTransaction.create({
    ...f.command,
    id: randomUUID(),
    kind: 'REFUND',
    referenceExternalTransactionId: 'bet-reference',
    money: Money.from(f.command.money),
  });
  wager.markPendingReference();
  return stored(wager);
}

describe('Wagering application ports (without ORM)', () => {
  it.each(['0.00', '25.00'])(
    'opens a wallet with %s and appends only the required opening records',
    async (amount) => {
      const f = fixture();
      const result = await f.create.execute({
        playerId: 'player',
        openingBalance: money(amount),
      });
      expect(result).toMatchObject({ balance: money(amount), version: '1' });
      expect(f.transaction.wallets.insert).toHaveBeenCalledOnce();
      expect(f.transaction.wagers.insert).toHaveBeenCalledTimes(
        amount === '0.00' ? 0 : 1,
      );
      expect(f.transaction.ledger.append).toHaveBeenCalledTimes(
        amount === '0.00' ? 0 : 1,
      );
      expect(f.transaction.outbox.append).toHaveBeenCalledTimes(
        amount === '0.00' ? 0 : 2,
      );
    },
  );

  it.each([
    ['BET', '20.00', 'PROCESSED', '80.00', 1],
    ['BET', '101.00', 'REJECTED', '100.00', 0],
    ['WIN', '20.00', 'PROCESSED', '120.00', 1],
    ['LOSS', '20.00', 'PROCESSED', '100.00', 0],
  ] as const)(
    'processes %s %s through one transaction scope',
    async (kind, amount, status, balance, changes) => {
      const f = fixture();
      const result = await f.submit.execute({
        ...f.command,
        kind,
        money: money(amount),
      });
      expect(result).toMatchObject({
        status,
        balance: money(balance),
        idempotentReplay: false,
      });
      expect(f.transaction.wallets.changeBalance).toHaveBeenCalledTimes(
        changes,
      );
      expect(f.transaction.ledger.append).toHaveBeenCalledTimes(changes);
      expect(f.transaction.outbox.append).toHaveBeenCalledTimes(1 + changes);
      expect(f.wallet.version).toBe(changes ? 2n : 1n);
    },
  );

  it('validates input before starting persistence', async () => {
    const f = fixture();
    const transaction = vi.spyOn(f.persistence, 'transaction');
    await expect(
      f.submit.execute({ ...f.command, idempotencyKey: '' }),
    ).rejects.toMatchObject({ failureCode: 'INVALID_COMMAND' });
    await expect(
      f.submit.execute({
        ...f.command,
        money: money('1000000000000000000.00'),
      }),
    ).rejects.toMatchObject({ failureCode: 'AMOUNT_OUT_OF_RANGE' });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('does not expose another player balance', async () => {
    const f = fixture();
    await expect(
      f.submit.execute({ ...f.command, playerId: 'stranger' }),
    ).resolves.toMatchObject({
      status: 'REJECTED',
      balance: null,
      failureCode: 'WALLET_PLAYER_MISMATCH',
    });
    expect(f.transaction.ledger.append).not.toHaveBeenCalled();
  });

  it('persists a missing reversal reference as pending', async () => {
    const f = fixture();
    await expect(
      f.submit.execute({
        ...f.command,
        kind: 'REFUND',
        referenceExternalTransactionId: 'missing',
      }),
    ).resolves.toMatchObject({ status: 'PENDING_REFERENCE' });
    expect(f.transaction.wagers.insert.mock.calls[0][0]).toMatchObject({
      referenceNextAttemptAt: expect.any(Date),
      referenceExpiresAt: expect.any(Date),
    });
    expect(f.transaction.ledger.append).not.toHaveBeenCalled();
  });

  it.each(['before lock', 'after lock', 'external alias'])(
    'replays the original balance: %s',
    async (mode) => {
      const f = fixture();
      const wager = WagerTransaction.create({
        ...f.command,
        id: randomUUID(),
        money: Money.from(f.command.money),
      });
      wager.markProcessed();
      const existing = stored(wager, {
        payloadHash: wagerPayloadHash(f.command),
        responseSnapshot: {
          transactionId: wager.id,
          walletId: f.wallet.id,
          status: 'PROCESSED',
          balance: money('7.00'),
        },
      });
      if (mode === 'before lock')
        f.transaction.wagers.findByKey.mockResolvedValue(existing);
      else if (mode === 'after lock')
        f.transaction.wagers.findByKey
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(existing);
      else f.transaction.wagers.findByExternalId.mockResolvedValue(existing);
      await expect(f.submit.execute(f.command)).resolves.toMatchObject({
        balance: money('7.00'),
        idempotentReplay: true,
      });
      expect(f.transaction.wallets.lock).toHaveBeenCalledTimes(
        mode === 'after lock' ? 1 : 0,
      );
      expect(f.transaction.wagers.bindKey).toHaveBeenCalledTimes(
        mode === 'external alias' ? 1 : 0,
      );
      expect(f.transaction.wallets.changeBalance).not.toHaveBeenCalled();
      expect(f.transaction.ledger.append).not.toHaveBeenCalled();
      expect(f.transaction.outbox.append).not.toHaveBeenCalled();
    },
  );

  it('rejects a divergent idempotency payload without locking or writing', async () => {
    const f = fixture();
    f.transaction.wagers.findByKey.mockResolvedValue(
      stored(
        WagerTransaction.create({
          ...f.command,
          id: randomUUID(),
          money: Money.from(f.command.money),
        }),
        { payloadHash: 'different' },
      ),
    );
    await expect(f.submit.execute(f.command)).rejects.toMatchObject({
      failureCode: 'TRANSACTION_ID_CONFLICT',
    });
    expect(f.transaction.wallets.lock).not.toHaveBeenCalled();
    expect(f.transaction.wagers.insert).not.toHaveBeenCalled();
  });

  it.each(['DUPLICATE', 'CONFLICT'] as const)(
    'handles Inbox %s before wallet access',
    async (reservation) => {
      const f = fixture();
      f.transaction.inbox.reserve.mockResolvedValue(reservation);
      if (reservation === 'DUPLICATE')
        await expect(
          f.submit.execute(f.command, 'message'),
        ).resolves.toBeNull();
      else
        await expect(
          f.submit.execute(f.command, 'message'),
        ).rejects.toMatchObject({ failureCode: 'INBOX_PAYLOAD_CONFLICT' });
      expect(f.transaction.wallets.lock).not.toHaveBeenCalled();
      expect(f.transaction.outbox.append).not.toHaveBeenCalled();
    },
  );

  it('skips an expired/lost reference claim without locking a wallet', async () => {
    const f = fixture();
    await expect(f.recover.execute('transaction', 'lease', now)).resolves.toBe(
      'SKIPPED',
    );
    expect(f.transaction.wallets.lock).not.toHaveBeenCalled();
  });

  it('defers an unresolved reference and releases its lease', async () => {
    const f = fixture();
    const item = pending(f);
    f.transaction.wagers.lockPending.mockResolvedValue(item);
    await expect(f.recover.execute(item.wager.id, 'lease', now)).resolves.toBe(
      'PENDING_REFERENCE',
    );
    expect(f.transaction.wagers.updatePending).toHaveBeenCalledWith(
      expect.objectContaining({
        attempts: 1,
        leaseToken: 'lease',
        nextAttemptAt: expect.any(Date),
      }),
    );
    expect(f.transaction.outbox.append).not.toHaveBeenCalled();
  });

  it.each(['ttl', 'attempts'])(
    'rejects an exhausted pending reference: %s',
    async (limit) => {
      const f = fixture();
      const item = {
        ...pending(f),
        ...(limit === 'ttl'
          ? { referenceExpiresAt: now }
          : { referenceAttempts: 19 }),
      };
      f.transaction.wagers.lockPending.mockResolvedValue(item);
      await expect(
        f.recover.execute(item.wager.id, 'lease', now),
      ).resolves.toBe('REJECTED');
      expect(item.wager.failureCode).toBe('REFERENCE_NOT_FOUND');
      expect(f.transaction.ledger.append).not.toHaveBeenCalled();
      expect(f.transaction.outbox.append).toHaveBeenCalledOnce();
    },
  );

  it('recovers a refund using domain rules and the same write context', async () => {
    const f = fixture();
    const item = pending(f);
    const bet = WagerTransaction.create({
      ...f.command,
      externalTransactionId: 'bet-reference',
      id: randomUUID(),
      money: Money.from(f.command.money),
    });
    bet.markProcessed();
    f.transaction.wagers.lockPending.mockResolvedValue(item);
    f.transaction.wagers.findByExternalId.mockResolvedValue(stored(bet));
    await expect(f.recover.execute(item.wager.id, 'lease', now)).resolves.toBe(
      'PROCESSED',
    );
    expect(f.wallet.balance.toJSON()).toEqual(money('120.00'));
    expect(f.transaction.wallets.changeBalance).toHaveBeenCalledOnce();
    expect(f.transaction.ledger.append).toHaveBeenCalledOnce();
    expect(f.transaction.outbox.append).toHaveBeenCalledTimes(2);
    expect(f.transaction.wagers.updatePending).toHaveBeenCalledWith(
      expect.objectContaining({ terminal: item.wager, nextAttemptAt: null }),
    );
  });

  it('propagates infrastructure failures instead of persisting business rejections', async () => {
    const f = fixture();
    const error = new PersistenceError(true);
    f.transaction.wallets.lock.mockRejectedValue(error);
    await expect(f.submit.execute(f.command)).rejects.toBe(error);
    expect(f.transaction.wagers.insert).not.toHaveBeenCalled();
    expect(f.transaction.outbox.append).not.toHaveBeenCalled();
  });

  it('audits an allowlisted permanent failure after rollback without moving money', async () => {
    const f = fixture();
    const scope = vi
      .spyOn(f.persistence, 'transaction')
      .mockRejectedValueOnce(new PersistenceError(false, true));
    await expect(f.submit.execute(f.command, 'message')).resolves.toMatchObject(
      {
        status: 'FAILED',
        failureCode: 'PROCESSING_FAILED',
        balance: money('100.00'),
      },
    );
    expect(scope).toHaveBeenCalledTimes(2);
    expect(f.transaction.inbox.reserve).toHaveBeenCalledOnce();
    expect(f.transaction.wallets.changeBalance).not.toHaveBeenCalled();
    expect(f.transaction.ledger.append).not.toHaveBeenCalled();
    expect(f.transaction.outbox.append.mock.calls[0][0].eventType).toBe(
      'WagerTransactionFailed',
    );
  });

  it('replays a concurrent winner instead of replacing it with a permanent failure audit', async () => {
    const f = fixture();
    const wager = WagerTransaction.create({
      ...f.command,
      id: randomUUID(),
      money: Money.from(f.command.money),
    });
    wager.markProcessed();
    const snapshot = {
      transactionId: wager.id,
      walletId: f.wallet.id,
      status: wager.status,
      balance: money('80.00'),
    };
    f.transaction.wagers.findByKey.mockResolvedValue(
      stored(wager, {
        payloadHash: wagerPayloadHash(f.command),
        responseSnapshot: snapshot,
      }),
    );
    vi.spyOn(f.persistence, 'transaction').mockRejectedValueOnce(
      new PersistenceError(false, true),
    );
    await expect(f.submit.execute(f.command)).resolves.toEqual({
      ...snapshot,
      idempotentReplay: true,
    });
    expect(f.transaction.wagers.insert).not.toHaveBeenCalled();
    expect(f.transaction.ledger.append).not.toHaveBeenCalled();
  });

  it('propagates a failed permanent audit instead of claiming the command was committed', async () => {
    const f = fixture();
    const error = new PersistenceError(false, true);
    const scope = vi
      .spyOn(f.persistence, 'transaction')
      .mockRejectedValue(error);
    await expect(f.submit.execute(f.command, 'message')).rejects.toBe(error);
    expect(scope).toHaveBeenCalledTimes(2);
  });

  it('audits a permanent failure in reference recovery without rewriting its response snapshot', async () => {
    const f = fixture();
    const item = pending(f);
    f.transaction.wagers.lockPending.mockResolvedValue(item);
    vi.spyOn(f.persistence, 'transaction').mockRejectedValueOnce(
      new PersistenceError(false, true),
    );
    await expect(f.recover.execute(item.wager.id, 'lease', now)).resolves.toBe(
      'FAILED',
    );
    expect(f.transaction.wagers.updatePending).toHaveBeenCalledWith(
      expect.objectContaining({ terminal: item.wager, nextAttemptAt: null }),
    );
    expect(f.transaction.ledger.append).not.toHaveBeenCalled();
    expect(f.transaction.outbox.append.mock.calls[0][0].eventType).toBe(
      'WagerTransactionFailed',
    );
  });

  it('propagates unknown internal failures instead of auditing them as permanent', async () => {
    const f = fixture();
    const error = new PersistenceError(false);
    const scope = vi
      .spyOn(f.persistence, 'transaction')
      .mockRejectedValueOnce(error);
    await expect(f.submit.execute(f.command)).rejects.toBe(error);
    expect(scope).toHaveBeenCalledOnce();
    expect(f.transaction.wagers.insert).not.toHaveBeenCalled();
  });

  it('counts reconciliation discrepancies without changing the balance', async () => {
    const f = fixture();
    const result = {
      walletId: f.wallet.id,
      storedBalance: money('100.00'),
      calculatedBalance: money('99.00'),
      difference: money('1.00'),
      consistent: false,
      entryCount: '1',
    };
    const read: WageringRead = {
      wallet: vi.fn(),
      transaction: vi.fn(),
      ledger: vi.fn(),
      reconcile: vi.fn().mockResolvedValue(result),
    };
    const mismatch = vi.spyOn(f.metrics, 'recordReconciliationMismatch');
    const queries = new WageringQueries(read, f.metrics);
    await expect(
      queries.reconcile(f.wallet.id, 'correlation'),
    ).resolves.toEqual(result);
    expect(mismatch).toHaveBeenCalledOnce();
    expect(f.transaction.wallets.changeBalance).not.toHaveBeenCalled();
  });
});

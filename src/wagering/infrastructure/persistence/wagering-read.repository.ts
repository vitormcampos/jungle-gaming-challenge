import { EntityManager } from '@mikro-orm/postgresql';
import { Inject, Injectable } from '@nestjs/common';
import {
  WageringRead,
  type TransactionLookup,
  type LedgerCursor,
} from '../../application/ports/wagering-read.js';
import { WageringError } from '../../application/wagering-error.js';
import { LedgerRecord } from './entities/ledger-record.entity.js';
import { WagerRecord } from './entities/wager-record.entity.js';
import { WalletRecord } from './entities/wallet-record.entity.js';
import { translatePersistenceError } from './persistence-errors.js';

@Injectable()
export class MikroWageringRead extends WageringRead {
  constructor(@Inject(EntityManager) private readonly em: EntityManager) {
    super();
  }

  async wallet(id: string) {
    try {
      const row = await this.em.fork().findOne(WalletRecord, id);
      if (!row) throw new WageringError('WALLET_NOT_FOUND');
      return {
        walletId: row.id,
        playerId: row.playerId,
        balance: { amount: row.balance, currency: row.currency },
        version: row.version.toString(),
      };
    } catch (error) {
      translatePersistenceError(error);
    }
  }

  async transaction(filter: TransactionLookup) {
    try {
      const row = await this.em.fork().findOne(WagerRecord, filter);
      if (!row) throw new WageringError('TRANSACTION_NOT_FOUND');
      return {
        transactionId: row.id,
        walletId: row.walletId,
        providerId: row.providerId ?? null,
        externalTransactionId: row.externalTransactionId ?? null,
        kind: row.kind,
        status: row.status,
        money: { amount: row.amount, currency: row.currency },
        failureCode: row.failureCode ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    } catch (error) {
      translatePersistenceError(error);
    }
  }

  async ledger(walletId: string, limit: number, after?: LedgerCursor) {
    try {
      const em = this.em.fork();
      if (!(await em.findOne(WalletRecord, walletId)))
        throw new WageringError('WALLET_NOT_FOUND');
      if (after && !(await em.findOne(LedgerRecord, { walletId, ...after })))
        throw new WageringError('INVALID_COMMAND');
      const rows = await em.find(
        LedgerRecord,
        {
          walletId,
          ...(after && {
            $or: [
              { createdAt: { $gt: after.createdAt } },
              { createdAt: after.createdAt, id: { $gt: after.id } },
            ],
          }),
        },
        { limit: limit + 1, orderBy: { createdAt: 'asc', id: 'asc' } },
      );
      return {
        items: rows
          .slice(0, limit)
          .map((row) => ({
            id: row.id,
            transactionId: row.transactionId,
            direction: row.direction,
            createdAt: row.createdAt,
            money: { amount: row.amount, currency: row.currency },
            balanceBefore: {
              amount: row.balanceBefore,
              currency: row.currency,
            },
            balanceAfter: { amount: row.balanceAfter, currency: row.currency },
          })),
        next:
          rows.length > limit
            ? { id: rows[limit - 1].id, createdAt: rows[limit - 1].createdAt }
            : undefined,
      };
    } catch (error) {
      translatePersistenceError(error);
    }
  }

  async reconcile(walletId: string) {
    try {
      const [row] = await this.em.fork().execute<
        {
          currency: string;
          stored: string;
          calculated: string;
          difference: string;
          consistent: boolean;
          entry_count: string;
        }[]
      >(
        `
        SELECT currency, balance::text AS stored, calculated::text,
          (balance - calculated)::text AS difference, balance = calculated AS consistent, entry_count
        FROM wallets CROSS JOIN LATERAL (
          SELECT coalesce(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END), 0.00) AS calculated,
            count(*)::text AS entry_count FROM wallet_ledger_entries WHERE wallet_id = wallets.id
        ) ledger WHERE wallets.id = ?`,
        [walletId],
      );
      if (!row) throw new WageringError('WALLET_NOT_FOUND');
      const money = (amount: string) => ({ amount, currency: row.currency });
      return {
        walletId,
        storedBalance: money(row.stored),
        calculatedBalance: money(row.calculated),
        difference: money(row.difference),
        consistent: row.consistent,
        entryCount: row.entry_count,
      };
    } catch (error) {
      translatePersistenceError(error);
    }
  }
}

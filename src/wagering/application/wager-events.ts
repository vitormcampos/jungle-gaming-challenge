import { randomUUID } from 'node:crypto';
import type { WagerTransaction } from '../domain/entities/wager-transaction.entity.js';
import type { Wallet } from '../domain/entities/wallet.entity.js';
import type { WalletLedgerEntry } from '../domain/entities/wallet-ledger-entry.entity.js';
import {
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WagerTransactionFailed,
  WagerTransactionPendingReference,
  WalletBalanceChanged,
} from '../domain/events/integration-event.js';
import type { WageringTransaction } from './ports/wagering-persistence.js';
import type { CommandContext } from './wagering.types.js';

/** Shared event policy for submission and reference recovery. */
export function appendWagerEvents(
  transaction: WageringTransaction,
  input: CommandContext,
  wager: WagerTransaction,
  wallet: Wallet,
  now: Date,
  entry?: WalletLedgerEntry,
): void {
  const metadata = {
    eventId: randomUUID(),
    aggregateId: wager.id,
    correlationId: input.correlationId ?? wager.id,
    causationId: input.causationId,
    occurredAt: now,
  };
  if (wager.status === 'PROCESSED')
    transaction.outbox.append(
      new WagerTransactionProcessed(metadata, wager),
      now,
    );
  else if (wager.status === 'REJECTED')
    transaction.outbox.append(
      new WagerTransactionRejected(metadata, wager),
      now,
    );
  else if (wager.status === 'FAILED')
    transaction.outbox.append(new WagerTransactionFailed(metadata, wager), now);
  else if (wager.status === 'PENDING_REFERENCE')
    transaction.outbox.append(
      new WagerTransactionPendingReference(metadata, wager),
      now,
    );
  else throw new Error('Unexpected wager status after processing');
  if (entry)
    transaction.outbox.append(
      new WalletBalanceChanged(
        { ...metadata, eventId: randomUUID(), aggregateId: wallet.id },
        wallet,
        entry,
      ),
      now,
    );
}

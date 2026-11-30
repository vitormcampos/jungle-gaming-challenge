import { createHash } from 'node:crypto';
import type { ProcessWagerCommand } from './wagering.types.js';

export function wagerPayloadHash(command: ProcessWagerCommand): string {
  const payload = JSON.stringify({
    externalTransactionId: command.externalTransactionId,
    gameId: command.gameId,
    kind: command.kind,
    money: { amount: command.money.amount, currency: command.money.currency },
    playerId: command.playerId,
    providerId: command.providerId,
    referenceExternalTransactionId: command.referenceExternalTransactionId,
    roundId: command.roundId,
    walletId: command.walletId,
  });
  return createHash('sha256').update(payload).digest('hex');
}

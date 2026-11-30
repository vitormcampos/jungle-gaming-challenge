import { createHash } from 'node:crypto';
import { wagerPayloadHash } from './wager-payload-hash.js';
import type { ProcessWagerCommand } from './wagering.types.js';

const command = {
  providerId: 'provider',
  externalTransactionId: 'external',
  idempotencyKey: 'key',
  playerId: 'player',
  walletId: 'wallet',
  roundId: 'round',
  gameId: 'game',
  kind: 'BET',
  money: { currency: 'BRL', amount: '20.00' },
} as const satisfies ProcessWagerCommand;

it('hashes sorted business fields only, omitting an absent reference', () => {
  const canonical =
    '{"externalTransactionId":"external","gameId":"game","kind":"BET","money":{"amount":"20.00","currency":"BRL"},"playerId":"player","providerId":"provider","roundId":"round","walletId":"wallet"}';
  expect(wagerPayloadHash(command)).toBe(
    createHash('sha256').update(canonical).digest('hex'),
  );
  expect(
    wagerPayloadHash({
      ...command,
      idempotencyKey: 'other',
      correlationId: 'trace',
      causationId: 'message',
    }),
  ).toBe(wagerPayloadHash(command));
  expect(
    wagerPayloadHash({
      ...command,
      money: { ...command.money, amount: '20.01' },
    }),
  ).not.toBe(wagerPayloadHash(command));
  expect(
    wagerPayloadHash({ ...command, referenceExternalTransactionId: 'target' }),
  ).not.toBe(wagerPayloadHash(command));
});

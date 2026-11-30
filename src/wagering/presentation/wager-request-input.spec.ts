import { wagerRequestInput } from './wager-request-input.js';

const envelope = {
  messageId: 'msg-123',
  type: 'WagerTransactionRequested',
  occurredAt: '2026-07-29T15:00:00.000Z',
  data: {
    providerId: 'provider-a',
    externalTransactionId: 'transaction-123',
    idempotencyKey: 'provider-a:transaction-123',
    playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
    walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: 'BET',
    money: { amount: '25.00', currency: 'BRL' },
  },
};

it('accepts exactly the challenge envelope and reads its data idempotency key', () => {
  expect(wagerRequestInput(envelope)).toMatchObject({
    messageId: 'msg-123',
    correlationId: 'msg-123',
    command: envelope.data,
  });
});
it.each([
  { ...envelope, type: 'Other' },
  { ...envelope, occurredAt: 'not-a-date' },
  { ...envelope, occurredAt: '2026-02-30T15:00:00.000Z' },
  { ...envelope, data: undefined },
  { ...envelope, data: { ...envelope.data, idempotencyKey: undefined } },
  { ...envelope, data: { ...envelope.data, kind: 'OPENING' } },
])('rejects an invalid transport/command contract', (invalid) => {
  expect(() => wagerRequestInput(invalid)).toThrow();
});

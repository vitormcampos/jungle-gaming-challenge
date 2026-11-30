import { Test } from '@nestjs/testing';
import { map } from 'rxjs';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { ProcessWagerTransaction } from '../src/wagering/application/process-wager-transaction.js';
import { OutboxRelay } from '../src/wagering/infrastructure/sqs/outbox-relay.js';
import { WagerConsumer } from '../src/wagering/infrastructure/sqs/wager-consumer.js';
import { PendingReferenceRecoveryService } from '../src/wagering/tasks/pending-reference-recovery.service.js';

it('returns submit results through Nest interceptors, preserving dynamic status and correlation headers', async () => {
  const execute = vi.fn();
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ProcessWagerTransaction)
    .useValue({ execute })
    .overrideProvider(OutboxRelay)
    .useValue({})
    .overrideProvider(WagerConsumer)
    .useValue({})
    .overrideProvider(PendingReferenceRecoveryService)
    .useValue({})
    .compile();
  const app = module.createNestApplication({ logger: false });
  app.useGlobalInterceptors({
    intercept: (_context, next) =>
      next.handle().pipe(map((body: unknown) => ({ result: body }))),
  });
  await app.init();
  try {
    for (const [status, code] of [
      ['PROCESSED', 200],
      ['PENDING_REFERENCE', 202],
      ['REJECTED', 422],
      ['FAILED', 500],
    ] as const) {
      const result = {
        transactionId: crypto.randomUUID(),
        status,
        balance: { amount: '80.00', currency: 'BRL' },
        idempotentReplay: false,
        ...(status === 'REJECTED' && { failureCode: 'INSUFFICIENT_FUNDS' }),
        ...(status === 'FAILED' && { failureCode: 'PROCESSING_FAILED' }),
      };
      execute.mockResolvedValueOnce(result);
      const response = await request(app.getHttpServer())
        .post('/wagering/transactions')
        .set('Idempotency-Key', 'key')
        .send({
          walletId: crypto.randomUUID(),
          playerId: 'player',
          providerId: 'provider',
          externalTransactionId: 'external',
          gameId: 'game',
          roundId: 'round',
          kind: 'BET',
          money: { amount: '20.00', currency: 'BRL' },
        })
        .expect(code);
      expect(response.body).toEqual({ result });
      expect(response.headers['x-correlation-id']).toMatch(/^[\da-f-]{36}$/);
      expect(execute.mock.lastCall?.[0].correlationId).toBe(
        response.headers['x-correlation-id'],
      );
    }
  } finally {
    await app.close();
  }
});

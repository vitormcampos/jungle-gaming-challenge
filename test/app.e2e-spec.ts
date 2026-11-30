import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from './../src/app.module.js';
import { OutboxRelay } from '../src/wagering/infrastructure/sqs/outbox-relay.js';
import { WagerConsumer } from '../src/wagering/infrastructure/sqs/wager-consumer.js';
import { PendingReferenceRecoveryService } from '../src/wagering/tasks/pending-reference-recovery.service.js';

describe('Application wiring (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(OutboxRelay)
      .useValue({})
      .overrideProvider(WagerConsumer)
      .useValue({})
      .overrideProvider(PendingReferenceRecoveryService)
      .useValue({})
      .compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  it('validates wallet IDs without contacting PostgreSQL or SQS', () => {
    return request(app.getHttpServer())
      .get('/wallets/not-a-uuid')
      .expect(400, { failureCode: 'INVALID_COMMAND' });
  });

  it('uses the same validation envelope for malformed JSON', () => {
    return request(app.getHttpServer())
      .post('/wallets')
      .set('Content-Type', 'application/json')
      .send('{')
      .expect(400, { failureCode: 'INVALID_COMMAND' });
  });

  afterEach(async () => {
    await app.close();
  });
});

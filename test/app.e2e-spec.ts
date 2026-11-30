import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from './../src/app.module.js';
import { OutboxRelay } from '../src/wagering/infrastructure/sqs/outbox-relay.js';
import { WagerConsumer } from '../src/wagering/infrastructure/sqs/wager-consumer.js';
import { PendingReferenceRecoveryService } from '../src/wagering/tasks/pending-reference-recovery.service.js';
import { WagerMetrics } from '../src/wagering/observability/wager-metrics.service.js';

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
      .overrideProvider(WagerMetrics)
      .useValue({
        scrape: vi.fn().mockResolvedValue({
          contentType: 'text/plain; version=0.0.4; charset=utf-8',
          body: '# HELP test_metric test\n# TYPE test_metric counter\ntest_metric 1\n',
        }),
      })
      .compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  it('validates wallet IDs without contacting PostgreSQL or SQS', () => {
    return request(app.getHttpServer())
      .get('/wallets/not-a-uuid')
      .expect(400, { failureCode: 'INVALID_COMMAND' });
  });

  it('keeps liveness healthy while readiness reports unavailable dependencies', async () => {
    await request(app.getHttpServer())
      .get('/health/live')
      .expect(200, { status: 'ok', info: {}, error: {}, details: {} });

    const response = await request(app.getHttpServer())
      .get('/health/ready')
      .expect(503);
    expect(response.body.error).toMatchObject({
      postgres: { status: 'down', message: 'PostgreSQL unavailable' },
      sqs: { status: 'down', message: 'SQS unavailable' },
    });
    expect(JSON.stringify(response.body)).not.toMatch(
      /smoke\.invalid|127\.0\.0\.1/,
    );
  });

  it('exposes Prometheus metrics without depending on the database or SQS', () => {
    return request(app.getHttpServer())
      .get('/metrics')
      .expect(200)
      .expect('Content-Type', /text\/plain/)
      .expect(/test_metric 1/);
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

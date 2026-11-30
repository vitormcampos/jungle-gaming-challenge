import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module.js';
import { WagerQueues } from '../../src/wagering/infrastructure/sqs/wager-queues.js';

const app = await NestFactory.create(AppModule, { logger: false });
app.enableShutdownHooks();
await app.listen(0, '127.0.0.1');

const address = app.getHttpServer().address();
if (!address || typeof address === 'string')
  throw new Error('Nest application did not bind a TCP port');

process.stdout.write(
  `${JSON.stringify({
    type: 'ready',
    port: address.port,
    queueUrl: await app.get(WagerQueues).commandUrl(),
  })}\n`,
);

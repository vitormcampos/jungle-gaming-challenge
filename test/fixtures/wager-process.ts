import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module.js';
import { WagerQueues } from '../../src/wagering/infrastructure/sqs/wager-queues.js';

const app = await NestFactory.create(AppModule, { logger: false });
app.enableShutdownHooks();

if (
  process.env.WAGER_TEST_PAUSE_BEFORE_ACK === '1' ||
  process.env.WAGER_TEST_REPORT_ACK === '1'
) {
  const queues = app.get(WagerQueues);
  queues.client.middlewareStack.add(
    (next, context) => async (args) => {
      if (
        context.commandName === 'ReceiveMessageCommand' &&
        process.env.WAGER_TEST_PAUSE_BEFORE_ACK === '1'
      ) {
        const input = args.input as { VisibilityTimeout?: number };
        input.VisibilityTimeout = 5;
      }
      if (context.commandName === 'DeleteMessageCommand') {
        if (process.env.WAGER_TEST_PAUSE_BEFORE_ACK === '1') {
          process.stderr.write('WAGER_TEST_BEFORE_ACK\n');
          await new Promise<void>(() => {});
        }

        const result = await next(args);
        if (process.env.WAGER_TEST_REPORT_ACK === '1')
          process.stderr.write('WAGER_TEST_ACKED\n');
        return result;
      }

      return next(args);
    },
    { step: 'initialize', name: 'wagerTestAckBoundary' },
  );
}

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

import { ConsoleLogger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: new ConsoleLogger({
      json: true,
      flattenParams: true,
      redact: [
        'authorization',
        'accessKeyId',
        'awsAccessKeyId',
        'secretAccessKey',
        'awsSecretAccessKey',
        'token',
        'money',
        'amount',
        'payload',
        'data',
      ],
    }),
  });
  app.enableShutdownHooks();

  const config = app.get(ConfigService);
  await app.listen(config.getOrThrow<number>('port'));
}

await bootstrap();

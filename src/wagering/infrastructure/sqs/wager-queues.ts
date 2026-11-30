import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppEnvironment } from '../../../config/environment.js';

export const MAX_RECEIVES = 5;
export const VISIBILITY_SECONDS = 60;

@Injectable()
export class WagerQueues implements OnApplicationShutdown {
  readonly client: SQSClient;
  private commands?: Promise<string>;
  private events?: Promise<string>;
  private deadLetter?: Promise<string>;
  private readonly provision: boolean;

  constructor(
    @Inject(ConfigService)
    private readonly config: ConfigService<AppEnvironment, true>,
  ) {
    const endpoint = config.get('awsEndpointUrl');
    const accessKeyId = config.get('awsAccessKeyId');
    const secretAccessKey = config.get('awsSecretAccessKey');

    this.provision =
      Boolean(endpoint) && config.get('nodeEnvironment') !== 'production';

    this.client = new SQSClient({
      region: config.get('awsRegion'),
      endpoint,
      useQueueUrlAsEndpoint: !endpoint,
      ...(accessKeyId &&
        secretAccessKey && { credentials: { accessKeyId, secretAccessKey } }),
      maxAttempts: 1,
    });
  }

  commandUrl(signal?: AbortSignal): Promise<string> {
    return (this.commands ??= this.resolveCommands(signal).catch(
      (error: unknown) => {
        this.commands = undefined;
        throw error;
      },
    ));
  }

  eventUrl(signal?: AbortSignal): Promise<string> {
    return (this.events ??= this.resolve(
      this.config.get('integrationEventsQueueName'),
      undefined,
      signal,
    ).catch((error: unknown) => {
      this.events = undefined;
      throw error;
    }));
  }

  deadLetterUrl(signal?: AbortSignal): Promise<string> {
    return (this.deadLetter ??= this.resolve(
      this.config.get('wageringDlqName'),
      this.provision ? { FifoQueue: 'true' } : undefined,
      signal,
    ).catch((error: unknown) => {
      this.deadLetter = undefined;
      throw error;
    }));
  }

  async checkAvailability(signal: AbortSignal): Promise<void> {
    const urls = await Promise.all([
      this.commandUrl(signal),
      this.deadLetterUrl(signal),
      this.eventUrl(signal),
    ]);
    const results = await Promise.all(
      urls.map((QueueUrl) =>
        this.client.send(
          new GetQueueAttributesCommand({
            QueueUrl,
            AttributeNames: ['QueueArn'],
          }),
          { abortSignal: this.requestSignal(signal) },
        ),
      ),
    );
    if (results.some(({ Attributes }) => !Attributes?.QueueArn))
      throw new Error('SQS queue health check returned no ARN');
  }

  async deadLetterMessageCount(signal?: AbortSignal): Promise<number> {
    const { Attributes } = await this.client.send(
      new GetQueueAttributesCommand({
        QueueUrl: await this.deadLetterUrl(signal),
        AttributeNames: ['ApproximateNumberOfMessages'],
      }),
      { abortSignal: this.requestSignal(signal) },
    );
    const count = Number(Attributes?.ApproximateNumberOfMessages ?? '0');
    if (!Number.isSafeInteger(count) || count < 0)
      throw new Error('SQS returned an invalid dead-letter queue count');
    return count;
  }

  private async resolveCommands(signal?: AbortSignal): Promise<string> {
    const name = this.config.get('wageringQueueName');
    if (!this.provision) return this.resolve(name, undefined, signal);

    const dlq = await this.deadLetterUrl(signal);
    const { Attributes } = await this.client.send(
      new GetQueueAttributesCommand({
        QueueUrl: dlq,
        AttributeNames: ['QueueArn'],
      }),
      { abortSignal: this.requestSignal(signal) },
    );
    if (!Attributes?.QueueArn)
      throw new Error('SQS did not return the dead-letter queue ARN');

    return this.resolve(
      name,
      {
        FifoQueue: 'true',
        VisibilityTimeout: String(VISIBILITY_SECONDS),
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: Attributes.QueueArn,
          maxReceiveCount: MAX_RECEIVES,
        }),
      },
      signal,
    );
  }

  private async resolve(
    name: string,
    attributes?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<string> {
    const options = { abortSignal: this.requestSignal(signal) };
    const { QueueUrl } = this.provision
      ? await this.client.send(
          new CreateQueueCommand({ QueueName: name, Attributes: attributes }),
          options,
        )
      : await this.client.send(
          new GetQueueUrlCommand({ QueueName: name }),
          options,
        );

    if (!QueueUrl) throw new Error('SQS did not return a queue URL');
    return QueueUrl;
  }

  private requestSignal(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(5000);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  onApplicationShutdown(): void {
    this.client.destroy();
  }
}

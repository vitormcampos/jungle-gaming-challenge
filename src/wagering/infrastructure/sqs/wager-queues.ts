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

  commandUrl(): Promise<string> {
    return (this.commands ??= this.resolveCommands().catch((error: unknown) => {
      this.commands = undefined;
      throw error;
    }));
  }

  eventUrl(): Promise<string> {
    return (this.events ??= this.resolve(
      this.config.get('integrationEventsQueueName'),
    ).catch((error: unknown) => {
      this.events = undefined;
      throw error;
    }));
  }

  private async resolveCommands(): Promise<string> {
    const name = this.config.get('wageringQueueName');
    if (!this.provision) return this.resolve(name);

    const dlq = await this.resolve(this.config.get('wageringDlqName'), {
      FifoQueue: 'true',
    });
    const { Attributes } = await this.client.send(
      new GetQueueAttributesCommand({
        QueueUrl: dlq,
        AttributeNames: ['QueueArn'],
      }),
      { abortSignal: AbortSignal.timeout(5000) },
    );
    if (!Attributes?.QueueArn)
      throw new Error('SQS did not return the dead-letter queue ARN');

    return this.resolve(name, {
      FifoQueue: 'true',
      VisibilityTimeout: String(VISIBILITY_SECONDS),
      RedrivePolicy: JSON.stringify({
        deadLetterTargetArn: Attributes.QueueArn,
        maxReceiveCount: MAX_RECEIVES,
      }),
    });
  }

  private async resolve(
    name: string,
    attributes?: Record<string, string>,
  ): Promise<string> {
    const options = { abortSignal: AbortSignal.timeout(5000) };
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

  onApplicationShutdown(): void {
    this.client.destroy();
  }
}

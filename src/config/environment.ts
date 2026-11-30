export type NodeEnvironment = 'development' | 'test' | 'production';

export interface AppEnvironment {
  nodeEnvironment: NodeEnvironment;
  port: number;
  databaseUrl: string;
  awsRegion: string;
  awsAccessKeyId?: string;
  awsSecretAccessKey?: string;
  awsEndpointUrl?: string;
  wageringQueueName: string;
  wageringDlqName: string;
  integrationEventsQueueName: string;
  referenceWorkerIntervalMs: number;
  referenceWorkerBatchSize: number;
}

type EnvironmentSource = Readonly<Record<string, string | undefined>>;

const DEVELOPMENT_DATABASE_URL =
  'postgresql://jungle:local_dev_only@localhost:5432/wagering';
const SQS_NAME_PATTERN = /^[A-Za-z0-9_-]{1,80}(?:\.fifo)?$/;
const MAX_SQS_QUEUE_NAME_LENGTH = 80;

function invalid(message: string): never {
  throw new Error(`Invalid environment configuration: ${message}`);
}

function readString(
  source: EnvironmentSource,
  key: string,
): string | undefined {
  const value = source[key];

  if (value === undefined) return undefined;
  if (value.trim() === '') return invalid(`${key} must be a non-empty string`);

  return value.trim();
}

function readQueueName(
  source: EnvironmentSource,
  key: string,
  defaultValue: string,
  fifo: boolean,
): string {
  const name = readString(source, key) ?? defaultValue;

  if (
    name.length > MAX_SQS_QUEUE_NAME_LENGTH ||
    !SQS_NAME_PATTERN.test(name) ||
    name.endsWith('.fifo') !== fifo
  ) {
    return invalid(
      `${key} must be a valid ${fifo ? 'FIFO' : 'standard'} SQS queue name`,
    );
  }

  return name;
}

function readBoundedInteger(
  source: EnvironmentSource,
  key: string,
  defaultValue: number,
  minimum: number,
  maximum: number,
): number {
  const raw = readString(source, key) ?? String(defaultValue);
  if (!/^\d+$/.test(raw)) return invalid(`${key} must be an integer`);

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    return invalid(`${key} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function validateDatabaseUrl(value: string): string {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    return invalid('DATABASE_URL must be a valid PostgreSQL URL');
  }

  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.hostname === '' ||
    url.pathname.length < 2
  ) {
    return invalid(
      'DATABASE_URL must include a PostgreSQL host and database name',
    );
  }

  return value;
}

function validateEndpoint(value: string | undefined): string | undefined {
  if (!value) return undefined;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return invalid('AWS_ENDPOINT_URL must be a valid HTTP(S) URL');
  }

  if (!['http:', 'https:'].includes(url.protocol)) {
    return invalid('AWS_ENDPOINT_URL must use HTTP or HTTPS');
  }

  return value;
}

export function validateEnvironment(source: EnvironmentSource): AppEnvironment {
  const rawNodeEnvironment = readString(source, 'NODE_ENV') ?? 'development';
  if (!['development', 'test', 'production'].includes(rawNodeEnvironment)) {
    return invalid('NODE_ENV must be development, test, or production');
  }
  const nodeEnvironment = rawNodeEnvironment as NodeEnvironment;

  const rawPort = readString(source, 'PORT') ?? '3000';
  if (!/^\d+$/.test(rawPort)) return invalid('PORT must be an integer');
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    return invalid('PORT must be between 1 and 65535');
  }

  const rawDatabaseUrl =
    readString(source, 'DATABASE_URL') ??
    (nodeEnvironment === 'development' ? DEVELOPMENT_DATABASE_URL : undefined);
  if (!rawDatabaseUrl) {
    return invalid(`DATABASE_URL is required in ${nodeEnvironment}`);
  }
  const databaseUrl = validateDatabaseUrl(rawDatabaseUrl);

  const rawAwsRegion = readString(source, 'AWS_REGION');
  if (!rawAwsRegion && nodeEnvironment === 'production') {
    return invalid('AWS_REGION is required in production');
  }
  const awsRegion = rawAwsRegion ?? 'us-east-1';
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(awsRegion)) {
    return invalid('AWS_REGION has an invalid format');
  }

  const awsAccessKeyId = readString(source, 'AWS_ACCESS_KEY_ID');
  const awsSecretAccessKey = readString(source, 'AWS_SECRET_ACCESS_KEY');
  if (Boolean(awsAccessKeyId) !== Boolean(awsSecretAccessKey)) {
    return invalid(
      'AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be configured together',
    );
  }

  return {
    nodeEnvironment,
    port,
    databaseUrl,
    awsRegion,
    awsAccessKeyId,
    awsSecretAccessKey,
    awsEndpointUrl: validateEndpoint(readString(source, 'AWS_ENDPOINT_URL')),
    wageringQueueName: readQueueName(
      source,
      'WAGER_TRANSACTIONS_QUEUE_NAME',
      'wager-transactions.fifo',
      true,
    ),
    wageringDlqName: readQueueName(
      source,
      'WAGER_TRANSACTIONS_DLQ_NAME',
      'wager-transactions-dlq.fifo',
      true,
    ),
    integrationEventsQueueName: readQueueName(
      source,
      'WAGER_EVENTS_QUEUE_NAME',
      'wager-events',
      false,
    ),
    referenceWorkerIntervalMs: readBoundedInteger(
      source,
      'REFERENCE_WORKER_INTERVAL_MS',
      1_000,
      100,
      60_000,
    ),
    referenceWorkerBatchSize: readBoundedInteger(
      source,
      'REFERENCE_WORKER_BATCH_SIZE',
      10,
      1,
      100,
    ),
  };
}

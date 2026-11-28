import { validateEnvironment } from './environment.js';

describe('validateEnvironment', () => {
  it('provides local defaults for development', () => {
    expect(validateEnvironment({})).toEqual({
      nodeEnvironment: 'development',
      port: 3000,
      databaseUrl: 'postgresql://jungle:local_dev_only@localhost:5432/wagering',
      awsRegion: 'us-east-1',
      awsAccessKeyId: undefined,
      awsSecretAccessKey: undefined,
      awsEndpointUrl: undefined,
      wageringQueueName: 'wager-transactions.fifo',
      wageringDlqName: 'wager-transactions-dlq.fifo',
      integrationEventsQueueName: 'wager-events',
    });
  });

  it('parses and returns validated application settings', () => {
    expect(
      validateEnvironment({
        NODE_ENV: 'test',
        PORT: '3100',
        DATABASE_URL: 'postgresql://test:secret@localhost:5432/wagering_test',
        AWS_REGION: 'eu-west-1',
        AWS_ENDPOINT_URL: 'http://localhost:4566',
        AWS_ACCESS_KEY_ID: 'test',
        AWS_SECRET_ACCESS_KEY: 'test-secret',
      }),
    ).toMatchObject({
      nodeEnvironment: 'test',
      port: 3100,
      databaseUrl: 'postgresql://test:secret@localhost:5432/wagering_test',
      awsRegion: 'eu-west-1',
      awsEndpointUrl: 'http://localhost:4566',
      awsAccessKeyId: 'test',
      awsSecretAccessKey: 'test-secret',
    });
  });

  it('requires a database URL in production without exposing its value', () => {
    expect(() => validateEnvironment({ NODE_ENV: 'production' })).toThrow(
      'DATABASE_URL is required in production',
    );
  });

  it('requires an AWS region in production when using the role credential chain', () => {
    expect(() =>
      validateEnvironment({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://app:secret@db:5432/wagering',
      }),
    ).toThrow('AWS_REGION is required in production');
  });

  it.each([
    { PORT: '0' },
    { PORT: '65536' },
    { PORT: '3000.5' },
    { NODE_ENV: 'staging' },
    { AWS_REGION: '---' },
    { DATABASE_URL: 'mysql://localhost/wagering' },
    { AWS_ENDPOINT_URL: 'ftp://localhost:4566' },
    { AWS_ACCESS_KEY_ID: 'only-one-half' },
    { WAGER_TRANSACTIONS_QUEUE_NAME: 'wager-transactions' },
    { WAGER_EVENTS_QUEUE_NAME: 'wager-events.fifo' },
  ])('rejects invalid settings %#', (invalidSettings) => {
    expect(() => validateEnvironment(invalidSettings)).toThrow(
      'Invalid environment configuration:',
    );
  });
});

import { vi } from 'bun:test';

// Bun 1.4 supplies test globals, but vi must be exposed explicitly for existing specs.
Object.assign(globalThis, { vi });

// Never use the developer database, AWS credentials or .env in any suite.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://smoke.invalid:5432/smoke_test';
process.env.AWS_REGION = 'us-east-1';
process.env.AWS_ENDPOINT_URL = 'http://127.0.0.1:1';
process.env.AWS_ACCESS_KEY_ID = 'test';
process.env.AWS_SECRET_ACCESS_KEY = 'test';
process.env.AWS_EC2_METADATA_DISABLED = 'true';

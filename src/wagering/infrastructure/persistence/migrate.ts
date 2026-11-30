import { MikroORM } from '@mikro-orm/postgresql';
import { validateEnvironment } from '../../../config/environment.js';
import { postgresConfig } from './postgres.config.js';

const direction = process.argv[2];
if (direction !== 'up' && direction !== 'down') {
  throw new Error('Expected migration direction: up or down');
}
if (!process.env.DATABASE_URL?.trim()) {
  throw new Error('Set DATABASE_URL explicitly before running migrations');
}

const { databaseUrl } = validateEnvironment(process.env);
const orm = await MikroORM.init(postgresConfig(databaseUrl));
try {
  if (direction === 'up') await orm.migrator.up();
  else await orm.migrator.down();
} finally {
  await orm.close();
}

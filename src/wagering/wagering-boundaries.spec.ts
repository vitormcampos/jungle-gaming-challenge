import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { Test } from '@nestjs/testing';
import { MODULE_METADATA } from '@nestjs/common/constants.js';
import { ProcessWagerTransaction } from './application/process-wager-transaction.js';
import { WageringPersistence } from './application/ports/wagering-persistence.js';
import { WagerMetrics } from './observability/wager-metrics.service.js';
import { WageringModule } from './wagering.module.js';
import { WagerQueuesModule } from './infrastructure/sqs/wager-queues.module.js';

const root = fileURLToPath(new URL('./', import.meta.url));

it('keeps application/domain free of ORM, persistence mappings and SQL helpers', () => {
  for (const layer of ['application', 'domain']) {
    const directory = resolve(root, layer);
    const files = readdirSync(directory, {
      recursive: true,
      encoding: 'utf8',
    }).filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(resolve(directory, file), 'utf8');
      expect(source, `${layer}/${file}`).not.toMatch(
        /@mikro-orm|EntityManager|infrastructure\/persistence|postgres-transaction/,
      );
    }
  }
  expect(
    existsSync(resolve(root, 'presentation/http/provider-auth.guard.ts')),
  ).toBe(false);
  expect(
    existsSync(
      resolve(
        root,
        'infrastructure/persistence/wagering-persistence.module.ts',
      ),
    ),
  ).toBe(false);
  expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, WageringModule)).toEqual([
    WagerQueuesModule,
  ]);
});

it('fails composition when mandatory metrics are missing', async () => {
  await expect(
    Test.createTestingModule({
      providers: [
        ProcessWagerTransaction,
        { provide: WageringPersistence, useValue: {} },
      ],
    }).compile(),
  ).rejects.toThrow('WagerMetrics');
});

it('fails composition when the persistence binding is missing', async () => {
  await expect(
    Test.createTestingModule({
      providers: [
        ProcessWagerTransaction,
        { provide: WagerMetrics, useValue: {} },
      ],
    }).compile(),
  ).rejects.toThrow('WageringPersistence');
});

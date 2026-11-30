import {
  DriverException,
  ValidationError,
  UniqueConstraintViolationException,
} from '@mikro-orm/core';
import { translatePersistenceError } from './persistence-errors.js';
import { PersistenceError } from '../../application/persistence-error.js';
import { WageringError } from '../../application/wagering-error.js';

it.each([
  '40P01',
  '40001',
  '08006',
  '55P03',
  '57P01',
  '53300',
  'ECONNREFUSED',
  'ETIMEDOUT',
])('classifies %s as a sanitized transient persistence error', (code) => {
  const driver = new DriverException(
    Object.assign(new Error('private database details'), { code }),
  );
  expect(() => translatePersistenceError(driver)).toThrow(
    new PersistenceError(true),
  );
  expect(() => translatePersistenceError(driver)).not.toThrow(
    'private database details',
  );
});

it('classifies unknown driver/ORM failures as internal, not business rejection', () => {
  expect(() =>
    translatePersistenceError(
      new DriverException(
        Object.assign(new Error('private details'), { code: 'P0001' }),
      ),
    ),
  ).toThrow(new PersistenceError(false));
  expect(() =>
    translatePersistenceError(new ValidationError('private mapping details')),
  ).toThrow(new PersistenceError(false));
});

it.each([
  ['22001', false, true],
  ['23514', false, false],
  ['P0001', false, false],
  ['40001', true, false],
] as const)(
  'classifies %s without turning unknown failures into terminal outcomes',
  (code, transient, permanent) => {
    expect.assertions(3);
    const error = new DriverException(
      Object.assign(new Error('private details'), { code }),
    );
    try {
      translatePersistenceError(error);
    } catch (translated) {
      expect(translated).toBeInstanceOf(PersistenceError);
      expect(translated).toMatchObject({ transient, permanent });
      expect((translated as Error).message).not.toContain('private details');
    }
  },
);

it('maps wallet uniqueness to the existing application conflict', () => {
  const driver = new UniqueConstraintViolationException(
    Object.assign(new Error('duplicate'), {
      constraint: 'wallets_player_currency_unique',
    }),
  );
  expect(() => translatePersistenceError(driver)).toThrow(
    new WageringError('WALLET_ALREADY_EXISTS'),
  );
});

it('preserves application failures rather than misclassifying them as infrastructure', () => {
  const error = new WageringError('TRANSACTION_ID_CONFLICT');
  expect(() => translatePersistenceError(error)).toThrow(error);
});

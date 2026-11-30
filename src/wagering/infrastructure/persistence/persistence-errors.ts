import { DriverException, ValidationError } from '@mikro-orm/core';
import { violatedConstraint } from '../../../../db/postgres-transaction.js';
import { PersistenceError } from '../../application/persistence-error.js';
import { WageringError } from '../../application/wagering-error.js';

export function translatePersistenceError(error: unknown): never {
  if (violatedConstraint(error) === 'wallets_player_currency_unique')
    throw new WageringError('WALLET_ALREADY_EXISTS');
  if (error instanceof DriverException) {
    const code = error.code ?? '';
    throw new PersistenceError(
      code.startsWith('08') ||
        [
          '40P01',
          '40001',
          '55P03',
          '57P01',
          '57P02',
          '57P03',
          '53300',
          'ECONNREFUSED',
          'ECONNRESET',
          'ETIMEDOUT',
        ].includes(code),
      // Deterministic storage failure, unlike unknown errors or invariant violations.
      code === '22001',
    );
  }
  if (error instanceof ValidationError) throw new PersistenceError(false);
  throw error;
}

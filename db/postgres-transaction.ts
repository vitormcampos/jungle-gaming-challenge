import {
  DriverException,
  UniqueConstraintViolationException,
} from '@mikro-orm/core';
import type { EntityManager } from '@mikro-orm/postgresql';

export function violatedConstraint(error: unknown): string | undefined {
  if (!(error instanceof UniqueConstraintViolationException)) return;
  const { cause } = error;
  return pgConstraint(cause) ?? pgConstraint(error);
}

function pgConstraint(error: unknown): string | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'constraint' in error &&
    typeof error.constraint === 'string'
  )
    return error.constraint;
}

export type PostgresRetrySqlState = '40P01' | '40001';
export type PostgresLockConflictObserver = (
  sqlState: PostgresRetrySqlState,
  retrying: boolean,
) => void;

export async function postgresTransaction<T>(
  em: EntityManager,
  work: (transaction: EntityManager) => Promise<T>,
  retryableConstraints: readonly string[] = [],
  observeLockConflict?: PostgresLockConflictObserver,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await em.fork().transactional(work);
    } catch (error) {
      const sqlState =
        error instanceof DriverException &&
        (error.code === '40P01' || error.code === '40001')
          ? error.code
          : undefined;
      if (sqlState) observeLockConflict?.(sqlState, attempt < 3);
      const retryableSql = sqlState !== undefined;
      if (
        attempt >= 3 ||
        (!retryableSql &&
          !retryableConstraints.includes(violatedConstraint(error) ?? ''))
      ) {
        throw error;
      }

      await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
    }
  }
}

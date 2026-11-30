import { EntityManager } from '@mikro-orm/postgresql';
import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { REFERENCE_LEASE_MS } from '../../application/reference-recovery-policy.js';

import {
  PendingReferenceClaims,
  type PendingReferenceClaim,
} from '../../application/ports/pending-reference-claims.js';
import { translatePersistenceError } from './persistence-errors.js';

interface PendingReferenceRow {
  id: string;
  wallet_id: string;
  provider_id: string;
  reference_attempts: number;
  created_at: Date | string;
}

@Injectable()
export class PendingReferenceClaimRepository extends PendingReferenceClaims {
  constructor(@Inject(EntityManager) private readonly em: EntityManager) {
    super();
  }

  async claimDue(
    now: Date,
    batchSize: number,
  ): Promise<PendingReferenceClaim[]> {
    const leaseToken = randomUUID();
    const leaseUntil = new Date(now.getTime() + REFERENCE_LEASE_MS);
    try {
      const rows = await this.em.fork().execute<PendingReferenceRow[]>(
        `
      WITH due AS (
        SELECT id FROM wager_transactions
        WHERE status = 'PENDING_REFERENCE'
          AND (reference_next_attempt_at <= ? OR reference_expires_at <= ?)
          AND (reference_lease_until IS NULL OR reference_lease_until <= ?)
        ORDER BY LEAST(reference_next_attempt_at, reference_expires_at), id
        LIMIT ? FOR UPDATE SKIP LOCKED
      )
      UPDATE wager_transactions AS wager
      SET reference_lease_token = ?, reference_lease_until = ?
      FROM due
      WHERE wager.id = due.id
      RETURNING wager.id, wager.wallet_id, wager.provider_id,
        wager.reference_attempts, wager.created_at
    `,
        [now, now, now, batchSize, leaseToken, leaseUntil],
      );

      return rows.map((row) => ({
        transactionId: row.id,
        walletId: row.wallet_id,
        providerId: row.provider_id,
        attempts: row.reference_attempts,
        createdAt:
          row.created_at instanceof Date
            ? row.created_at
            : new Date(row.created_at),
        leaseToken,
      }));
    } catch (error) {
      translatePersistenceError(error);
    }
  }
}

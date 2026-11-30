export interface PendingReferenceClaim {
  transactionId: string;
  walletId: string;
  providerId: string;
  attempts: number;
  createdAt: Date;
  leaseToken: string;
}

export abstract class PendingReferenceClaims {
  abstract claimDue(
    now: Date,
    batchSize: number,
  ): Promise<PendingReferenceClaim[]>;
}

import {
  DomainError,
  InvalidTransactionStateError,
  WagerRuleError,
} from '../domain-error.js';
import type { WagerFailureCode } from '../domain-error.types.js';
import { Money } from '../value-objects/money.js';
import {
  WagerTransactionKind,
  WagerTransactionStatus,
  type OpeningWagerTransactionProps,
  type WagerTransactionCreateProps,
  type WagerTransactionSnapshot,
} from './wager-transaction.types.js';

const TRANSITIONS: Readonly<
  Record<WagerTransactionStatus, readonly WagerTransactionStatus[]>
> = {
  PENDING: ['PROCESSED', 'REJECTED', 'FAILED', 'PENDING_REFERENCE'],
  PENDING_REFERENCE: ['PROCESSED', 'REJECTED', 'FAILED'],
  PROCESSED: [],
  REJECTED: [],
  FAILED: [],
};

const ACTIVE_REVERSAL_STATUSES = new Set<WagerTransactionStatus>([
  'PENDING',
  'PENDING_REFERENCE',
  'PROCESSED',
]);

const FAILURE_CODES = new Set<WagerFailureCode>([
  'INSUFFICIENT_FUNDS',
  'BALANCE_LIMIT_EXCEEDED',
  'REVERSAL_WOULD_OVERDRAW',
  'REFERENCE_NOT_FOUND',
  'INVALID_REFERENCE',
  'REVERSAL_ALREADY_APPLIED',
  'REVERSAL_AMOUNT_MISMATCH',
  'CURRENCY_MISMATCH',
  'WALLET_PLAYER_MISMATCH',
  'TRANSACTION_ID_CONFLICT',
  'PROCESSING_FAILED',
]);

const KINDS = new Set<WagerTransactionKind>(
  Object.values(WagerTransactionKind),
);
const PROVIDER_KINDS = new Set<WagerTransactionKind>([
  'BET',
  'WIN',
  'LOSS',
  'REFUND',
  'ROLLBACK',
]);
const STATUSES = new Set<WagerTransactionStatus>(
  Object.values(WagerTransactionStatus),
);

export class WagerTransaction {
  readonly id: string;
  readonly providerId?: string;
  readonly externalTransactionId?: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId?: string;
  readonly gameId?: string;
  readonly kind: WagerTransactionKind;
  readonly money: Money;
  readonly referenceExternalTransactionId?: string;

  #status: WagerTransactionStatus;
  #failureCode?: WagerFailureCode;

  private constructor(props: WagerTransactionSnapshot) {
    this.assertValidSnapshot(props);

    this.id = props.id;
    this.providerId = props.providerId;
    this.externalTransactionId = props.externalTransactionId;
    this.playerId = props.playerId;
    this.walletId = props.walletId;
    this.roundId = props.roundId;
    this.gameId = props.gameId;
    this.kind = props.kind;
    this.money = props.money;
    this.referenceExternalTransactionId = props.referenceExternalTransactionId;
    this.#status = props.status;
    this.#failureCode = props.failureCode;
    Object.freeze(this);
  }

  static create(props: WagerTransactionCreateProps): WagerTransaction {
    if (!PROVIDER_KINDS.has(props.kind)) {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'Provider transactions cannot use OPENING',
      );
    }
    const transaction = new WagerTransaction({ ...props, status: 'PENDING' });
    transaction.assertProviderCreationRules();
    return transaction;
  }

  static open(props: OpeningWagerTransactionProps): WagerTransaction {
    return new WagerTransaction({
      ...props,
      kind: 'OPENING',
      status: 'PENDING',
    });
  }

  static rehydrate(props: WagerTransactionSnapshot): WagerTransaction {
    return new WagerTransaction(props);
  }

  get status(): WagerTransactionStatus {
    return this.#status;
  }

  get failureCode(): WagerFailureCode | undefined {
    return this.#failureCode;
  }

  isTerminal(): boolean {
    return (
      this.#status === 'PROCESSED' ||
      this.#status === 'REJECTED' ||
      this.#status === 'FAILED'
    );
  }

  affectsBalance(): boolean {
    return this.kind !== 'LOSS' && !this.money.isZero();
  }

  requiresReference(): boolean {
    return this.kind === 'REFUND' || this.kind === 'ROLLBACK';
  }

  markPendingReference(): void {
    if (!TRANSITIONS[this.#status].includes('PENDING_REFERENCE')) {
      throw new InvalidTransactionStateError();
    }
    if (!this.requiresReference() || !this.referenceExternalTransactionId) {
      throw new WagerRuleError(
        'INVALID_REFERENCE',
        'Only REFUND and ROLLBACK transactions with a reference can be pending',
      );
    }
    this.transitionTo('PENDING_REFERENCE');
  }

  markProcessed(): void {
    this.transitionTo('PROCESSED');
  }

  markRejected(failureCode: WagerFailureCode): void {
    this.transitionTo('REJECTED', failureCode);
  }

  markFailed(failureCode: WagerFailureCode): void {
    this.transitionTo('FAILED', failureCode);
  }

  validateReferenceTarget(reference: WagerTransaction): void {
    if (
      !this.referenceExternalTransactionId ||
      this.referenceExternalTransactionId !== reference.externalTransactionId ||
      !this.providerId ||
      this.providerId !== reference.providerId
    ) {
      throw new WagerRuleError('INVALID_REFERENCE', 'Reference does not match');
    }

    if (
      this.playerId !== reference.playerId ||
      this.walletId !== reference.walletId
    ) {
      throw new WagerRuleError(
        'WALLET_PLAYER_MISMATCH',
        'Reference must belong to the same player and wallet',
      );
    }
    if (this.money.currency !== reference.money.currency) {
      throw new WagerRuleError(
        'CURRENCY_MISMATCH',
        'Reference must use the same currency',
      );
    }
    if (!this.roundId || this.roundId !== reference.roundId) {
      throw new WagerRuleError(
        'INVALID_REFERENCE',
        'Reference must belong to the same round',
      );
    }
    let validReferenceKind = false;
    switch (this.kind) {
      case 'WIN':
      case 'REFUND':
        validReferenceKind = reference.kind === 'BET';
        break;
      case 'ROLLBACK':
        validReferenceKind =
          reference.kind === 'BET' ||
          reference.kind === 'WIN' ||
          reference.kind === 'REFUND';
        break;
      default:
        break;
    }

    if (!validReferenceKind) {
      throw new WagerRuleError(
        'INVALID_REFERENCE',
        'Reference transaction type is invalid',
      );
    }

    if (
      (this.kind === 'REFUND' || this.kind === 'ROLLBACK') &&
      !this.money.equals(reference.money)
    ) {
      throw new WagerRuleError(
        'REVERSAL_AMOUNT_MISMATCH',
        'Reversal amount must equal the referenced transaction amount',
      );
    }
  }

  validateReference(
    reference: WagerTransaction,
    relatedTransactions: readonly WagerTransaction[] = [],
  ): void {
    this.validateReferenceTarget(reference);
    if (reference.status !== 'PROCESSED') {
      throw new WagerRuleError(
        'INVALID_REFERENCE',
        'Reference is not processed',
      );
    }
    if (this.requiresReference()) {
      const alreadyReversed = relatedTransactions.some(
        (transaction) =>
          transaction.id !== this.id &&
          transaction.providerId === this.providerId &&
          transaction.walletId === this.walletId &&
          transaction.kind === this.kind &&
          transaction.referenceExternalTransactionId ===
            reference.externalTransactionId &&
          ACTIVE_REVERSAL_STATUSES.has(transaction.status),
      );
      if (alreadyReversed) {
        throw new WagerRuleError(
          'REVERSAL_ALREADY_APPLIED',
          'Transaction has already been reversed by this transaction type',
        );
      }
    }
  }

  private transitionTo(
    status: WagerTransactionStatus,
    failureCode?: WagerFailureCode,
  ): void {
    if (!TRANSITIONS[this.#status].includes(status)) {
      throw new InvalidTransactionStateError();
    }

    this.#status = status;
    this.#failureCode = failureCode;
  }

  private assertProviderCreationRules(): void {
    if (
      !this.providerId?.trim() ||
      !this.externalTransactionId?.trim() ||
      !this.roundId?.trim() ||
      !this.gameId?.trim() ||
      !this.money.isPositive()
    ) {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'Provider transactions require identifiers and a positive amount',
      );
    }

    const hasReference = Boolean(this.referenceExternalTransactionId);
    if (
      (this.requiresReference() && !hasReference) ||
      (!this.requiresReference() && this.kind !== 'WIN' && hasReference)
    ) {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'REFUND and ROLLBACK require a reference; only WIN may optionally reference',
      );
    }
  }

  private assertValidSnapshot(props: WagerTransactionSnapshot): void {
    if (
      !props.id?.trim() ||
      !props.playerId?.trim() ||
      !props.walletId?.trim() ||
      !(props.money instanceof Money) ||
      props.money.isNegative() ||
      !KINDS.has(props.kind) ||
      !STATUSES.has(props.status)
    ) {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'Wager transaction snapshot is invalid',
      );
    }

    if (
      props.referenceExternalTransactionId !== undefined &&
      !props.referenceExternalTransactionId.trim()
    ) {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'Reference transaction ID must be non-empty when provided',
      );
    }

    if (props.kind === 'OPENING' && props.referenceExternalTransactionId) {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'OPENING transactions cannot have a reference',
      );
    }

    if (
      props.status === 'PENDING_REFERENCE' &&
      ((props.kind !== 'REFUND' && props.kind !== 'ROLLBACK') ||
        !props.referenceExternalTransactionId)
    ) {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'Only REFUND and ROLLBACK transactions can be pending a reference',
      );
    }

    if (props.failureCode && !FAILURE_CODES.has(props.failureCode)) {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'Wager transaction failure code is invalid',
      );
    }
    if (
      (props.status === 'REJECTED' || props.status === 'FAILED') !==
      Boolean(props.failureCode)
    ) {
      throw new DomainError(
        'INVALID_WAGER_TRANSACTION',
        'Rejected and failed transactions require a failure code',
      );
    }
  }
}

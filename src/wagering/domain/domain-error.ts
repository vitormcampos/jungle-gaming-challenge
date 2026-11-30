import type {
  DomainErrorCode,
  WagerFailureCode,
} from './domain-error.types.js';

export class DomainError extends Error {
  constructor(
    readonly failureCode: DomainErrorCode,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class MoneyFormatError extends DomainError {
  constructor() {
    super(
      'INVALID_MONEY_FORMAT',
      'Money amount must be a decimal string with exactly two fractional digits',
    );
  }
}

export class InvalidCurrencyCodeError extends DomainError {
  constructor() {
    super(
      'INVALID_CURRENCY_CODE',
      'Currency code must contain three uppercase letters',
    );
  }
}

export class CurrencyMismatchError extends DomainError {
  constructor() {
    super('CURRENCY_MISMATCH', 'Money operations require matching currencies');
  }
}

export class WagerRuleError extends DomainError {
  declare readonly failureCode: WagerFailureCode;

  constructor(failureCode: WagerFailureCode, message: string) {
    super(failureCode, message);
  }
}

export class InvalidTransactionStateError extends DomainError {
  constructor() {
    super(
      'INVALID_TRANSACTION_STATE',
      'The transaction cannot transition from its current state',
    );
  }
}

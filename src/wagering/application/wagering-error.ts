export class WageringError extends Error {
  constructor(
    readonly failureCode:
      | 'WALLET_ALREADY_EXISTS'
      | 'WALLET_NOT_FOUND'
      | 'TRANSACTION_NOT_FOUND'
      | 'INBOX_PAYLOAD_CONFLICT'
      | 'TRANSACTION_ID_CONFLICT'
      | 'INVALID_COMMAND'
      | 'AMOUNT_OUT_OF_RANGE',
  ) {
    super(failureCode);
    this.name = 'WageringError';
  }
}

import { WageringError } from '../application/wagering-error.js';
import type { ProcessWagerCommand } from '../application/wagering.types.js';
import { Money } from '../domain/value-objects/money.js';

export function invalidInput(): never {
  throw new WageringError('INVALID_COMMAND');
}

export function objectInput(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return invalidInput();

  return value as Record<string, unknown>;
}

export function textInput(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 255 ||
    /\p{Cc}/u.test(value)
  )
    return invalidInput();

  return value;
}

export function uuidInput(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)
  )
    return invalidInput();

  return value.toLowerCase();
}

export function moneyInput(value: unknown) {
  const { amount, currency } = objectInput(value);
  if (
    typeof amount !== 'string' ||
    typeof currency !== 'string' ||
    amount.length > 255
  )
    return invalidInput();

  return Money.from({ amount, currency }).toJSON();
}

export function wagerInput(
  value: unknown,
  idempotencyKey: unknown,
): ProcessWagerCommand {
  const body = objectInput(value);
  const { kind, referenceExternalTransactionId } = body;
  if (
    kind !== 'BET' &&
    kind !== 'WIN' &&
    kind !== 'LOSS' &&
    kind !== 'REFUND' &&
    kind !== 'ROLLBACK'
  )
    return invalidInput();

  return {
    kind,
    walletId: uuidInput(body.walletId),
    providerId: textInput(body.providerId),
    playerId: textInput(body.playerId),
    roundId: textInput(body.roundId),
    gameId: textInput(body.gameId),
    externalTransactionId: textInput(body.externalTransactionId),
    idempotencyKey: textInput(idempotencyKey),
    money: moneyInput(body.money),
    referenceExternalTransactionId:
      referenceExternalTransactionId === undefined
        ? undefined
        : textInput(referenceExternalTransactionId),
  };
}

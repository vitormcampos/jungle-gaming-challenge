import {
  invalidInput,
  objectInput,
  textInput,
  wagerInput,
} from './wager-input.js';

export function wagerRequestInput(value: unknown) {
  const envelope = objectInput(value);
  if (envelope.type !== 'WagerTransactionRequested') return invalidInput();
  const occurredAt = textInput(envelope.occurredAt);
  const timestamp = new Date(occurredAt);
  if (
    !Number.isFinite(timestamp.getTime()) ||
    timestamp.toISOString() !== occurredAt
  )
    return invalidInput();
  const messageId = textInput(envelope.messageId);
  const correlationId =
    envelope.correlationId === undefined
      ? messageId
      : textInput(envelope.correlationId);
  const data = objectInput(envelope.data);
  return {
    messageId,
    correlationId,
    command: wagerInput(data, data.idempotencyKey),
  };
}

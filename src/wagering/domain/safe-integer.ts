/** Serialize nonmonetary counters only; never use this for Money. */
export function safeInteger(value: string | bigint): number {
  const integer = typeof value === 'bigint' ? value : BigInt(value);
  if (integer < 0n || integer > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RangeError(
      'Counter cannot be represented as a JSON safe integer',
    );
  return Number(integer);
}

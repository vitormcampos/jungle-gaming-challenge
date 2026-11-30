import { safeInteger } from './safe-integer.js';

it.each(['0', 1n, String(Number.MAX_SAFE_INTEGER)])(
  'serializes the nonmonetary counter %s exactly',
  (value) => {
    const result = safeInteger(value);
    expect(Number.isSafeInteger(result)).toBe(true);
    expect(BigInt(result)).toBe(BigInt(value));
  },
);
it.each([-1n, BigInt(Number.MAX_SAFE_INTEGER) + 1n])(
  'rejects unsafe nonmonetary counter %s',
  (value) => {
    expect(() => safeInteger(value)).toThrow(RangeError);
  },
);

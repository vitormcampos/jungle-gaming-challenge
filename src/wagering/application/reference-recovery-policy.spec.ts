import {
  nextReferenceAttemptAt,
  REFERENCE_MAX_DELAY_MS,
} from './reference-recovery-policy.js';

describe('reference recovery policy', () => {
  it('doubles retry delay and caps it at fifteen minutes', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');

    expect(nextReferenceAttemptAt(now, 1).getTime() - now.getTime()).toBe(
      2_000,
    );
    expect(nextReferenceAttemptAt(now, 2).getTime() - now.getTime()).toBe(
      4_000,
    );
    expect(nextReferenceAttemptAt(now, 20).getTime() - now.getTime()).toBe(
      REFERENCE_MAX_DELAY_MS,
    );
  });
});

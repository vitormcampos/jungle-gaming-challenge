export const REFERENCE_MAX_ATTEMPTS = 20;
export const REFERENCE_TTL_MS = 24 * 60 * 60 * 1_000;
export const REFERENCE_LEASE_MS = 60 * 1_000;
export const REFERENCE_INITIAL_DELAY_MS = 1_000;
export const REFERENCE_MAX_DELAY_MS = 15 * 60 * 1_000;

export function nextReferenceAttemptAt(now: Date, attempts: number): Date {
  const delay = Math.min(
    REFERENCE_MAX_DELAY_MS,
    REFERENCE_INITIAL_DELAY_MS * 2 ** attempts,
  );
  return new Date(now.getTime() + delay);
}

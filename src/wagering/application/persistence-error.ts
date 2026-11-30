/** Sanitized persistence failure. Never a terminal business rejection. */
export class PersistenceError extends Error {
  constructor(readonly transient: boolean) {
    super(
      transient
        ? 'Persistence temporarily unavailable'
        : 'Persistence operation failed',
    );
    this.name = 'PersistenceError';
  }
}

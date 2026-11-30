import { setTimeout as delay } from 'node:timers/promises';

// Bun 1.4.4 has vi.fn()/spies but not vi.waitFor(). Keep polling assertions bounded.
export async function waitFor<T>(
  assertion: () => T | Promise<T>,
  { timeout = 1000, interval = 50 } = {},
): Promise<T> {
  const deadline = performance.now() + timeout;
  for (;;) {
    try {
      return await assertion();
    } catch (error) {
      if (performance.now() >= deadline) throw error;
      await delay(interval);
    }
  }
}

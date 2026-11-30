import { vi } from 'bun:test';
import type { WagerMetrics } from '../../src/wagering/observability/wager-metrics.service.js';

/** Explicit financial-path metrics double; no operational collectors or network calls. */
export function stubWagerMetrics(): WagerMetrics {
  return {
    recordTransaction: vi.fn(),
    recordReconciliationMismatch: vi.fn(),
    recordDuplicate: vi.fn(),
    recordRetry: vi.fn(),
    recordLockConflict: vi.fn(),
    observeProcessingDuration: vi.fn(),
    observeOutboxPublishLag: vi.fn(),
  } as unknown as WagerMetrics;
}

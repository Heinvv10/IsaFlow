/** The browser must stop reusing a create's key before the server forgets it, or a late retry would create again. */
import { describe, expect, it } from 'vitest';
import { KEY_REUSE_MS } from '@/components/accounting/customer-invoices/useSentCreates';
import { KEY_TTL_HOURS } from '@/lib/idempotency/withHttpIdempotency';

describe('invoice create key lifetime', () => {
  it('is reused for less time than the server keeps it, with an hour to spare for clocks', () => {
    expect(KEY_REUSE_MS).toBeLessThanOrEqual((KEY_TTL_HOURS - 1) * 3_600_000);
    expect(KEY_REUSE_MS).toBeGreaterThan(0);
  });
});

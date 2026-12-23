/** A success settles another send's warning only while the server still answers both with one invoice. */
import { describe, expect, it } from 'vitest';
import { KEY_ANSWERS_MS } from '@/components/accounting/customer-invoices/useSentCreates';
import { KEY_TTL_HOURS } from '@/lib/idempotency/withHttpIdempotency';

describe('invoice create key lifetime', () => {
  it('is taken to answer for less time than the server keeps it, with an hour to spare for clocks', () => {
    expect(KEY_ANSWERS_MS).toBeLessThanOrEqual((KEY_TTL_HOURS - 1) * 3_600_000);
    expect(KEY_ANSWERS_MS).toBeGreaterThan(0);
  });
});

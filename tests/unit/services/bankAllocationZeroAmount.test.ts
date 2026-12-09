import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/neon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/neon')>();
  return { ...actual, sql: vi.fn(async () => [] as unknown[]), withTransaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(vi.fn())) };
});

import { sql } from '@/lib/neon';
import { enterFakeRequestCtx } from '../helpers/requestCtx';
import { allocateTransaction } from '@/modules/accounting/services/bank/bankAllocationService';
import { isBankAllocationRefusal } from '@/modules/accounting/services/bank/bankAllocationRefusal';

const CO = '00000000-0000-0000-0000-00000000000c';
const TX = '00000000-0000-0000-0000-0000000000a1';
const zeroRow = {
  id: TX, company_id: CO, status: 'imported', amount: '0.00', feed_state: 'posted',
  matched_journal_line_id: null, bank_account_id: 'bank-1', transaction_date: '2026-12-07',
};

beforeEach(() => {
  vi.mocked(sql).mockReset();
  vi.mocked(sql).mockImplementation(async () => [zeroRow] as unknown[]);
  enterFakeRequestCtx();
});

describe('allocateTransaction on a R0.00 line', () => {
  it.each(['account', 'supplier', 'customer'] as const)('refuses %s typed, before any write', async (type) => {
    let caught: unknown;
    try { await allocateTransaction(CO, TX, 'gl-1', 'user-1', undefined, type, 'entity-1', 'standard'); } catch (e) { caught = e; }
    expect(isBankAllocationRefusal(caught)).toBe(true);
    expect((caught as Error).message).toMatch(/zero amount/);
    expect((caught as Error).message).not.toMatch(/Invalid journal entry/);
    const texts = vi.mocked(sql).mock.calls.map((c) => (c[0] as unknown as string[]).join('?'));
    expect(texts.some((t) => /\bINSERT\b|(?<!FOR )\bUPDATE\b/i.test(t))).toBe(false);
  });
});

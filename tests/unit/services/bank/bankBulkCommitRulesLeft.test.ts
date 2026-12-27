// The rule pass after an upload is capped: its result says what is left, so the upload never reads as finished.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/neon', () => ({ sql: vi.fn(async () => []), withSavepoint: (_name: string, run: () => unknown) => run() }));
vi.mock('@/modules/accounting/services/bank/bankRulesService', () => ({ applyRules: vi.fn() }));

import { applyRules } from '@/modules/accounting/services/bank/bankRulesService';
import { applyRulesAfterBulkFile } from '@/modules/accounting/services/bank/bankBulkCommitRules';

const run = async (left: number) => {
  vi.mocked(applyRules).mockResolvedValue({ applied: 100, skipped: left, entries: [], autoPostLeftForNextRun: left });
  return applyRulesAfterBulkFile('c', 'a', 'u', 's.csv', 'b');
};

describe('applyRulesAfterBulkFile', () => {
  it('says how many are done and how many are left', async () => {
    expect((await run(34)).notes).toEqual(['100 categorised by the bank rules, 34 left: run the rules again on this account.']);
  });
  it('says nothing when the run finished', async () => {
    expect((await run(0)).notes).toEqual([]);
  });
});

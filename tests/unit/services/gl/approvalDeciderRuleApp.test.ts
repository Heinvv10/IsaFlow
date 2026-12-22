/**
 * idMayDecide beyond approval_requests: approving a tax directive, importing open documents past enforcement on one's own
 * rank, and the sole-approver exception of the bank controls. A user whose id is not UUID-shaped decides nothing there
 * either, and counts as nobody's other approver. (Requests: approvalDecisionAuthority; SQL: w7-aab-decider-rule.)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: vi.fn(), withSavepoint: vi.fn() }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/modules/accounting/services/gl/approvalEnforcement', () => ({
  isEnforced: async () => true, strictestActiveRuleRole: async () => 'owner', SUPPLIER_BANK_VERIFIER_FLOOR: 'admin',
}));

import { sql } from '@/lib/neon';
import { isSoleAtFloor } from '@/modules/accounting/services/bank/bankControlRefusal';
import { assertMayImportOpenBills } from '@/modules/accounting/services/gl/approvalGateExempt';
import { ID_MAY_NOT_DECIDE } from '@/modules/accounting/services/gl/approvalRank';
import { anotherApproverBlocks, approversAtCreate, judgeDirectiveApprover } from '@/modules/accounting/services/payroll/taxDirectiveApprover';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const BOT = 'import-bot-1';
const member = (user_id: string, role = 'owner') => ({ user_id, role, is_active: true, status: 'active', suspended_at: null });
const answers = (...rows: unknown[][]) => rows.forEach((r) => vi.mocked(sql).mockResolvedValueOnce(r as never));

beforeEach(() => { vi.mocked(sql).mockReset(); });

describe('a tax directive', () => {
  it('is not approved by such a user, and nothing is read first', async () => {
    await expect(judgeDirectiveApprover('c', 'd', BOT)).rejects.toThrow(ID_MAY_NOT_DECIDE);
    expect(sql).not.toHaveBeenCalled();
  });

  it('such a member blocks no self-approval, now or on the recorded roster; another owner does', async () => {
    answers([member(BOT)]);
    expect(await anotherApproverBlocks('c', A, [BOT])).toBe(false);
    answers([member(BOT), member(B)]);
    expect(await anotherApproverBlocks('c', A, [])).toBe(true);
    answers([]);
    expect(await anotherApproverBlocks('c', A, [B])).toBe(true); // removed since
  });

  it('such a member is not recorded as an approver at capture', async () => {
    answers([{ has_claims: true }], [member(BOT), member(B)]);
    expect(await approversAtCreate('c', A)).toEqual([B]);
  });
});

describe('importing open documents past enforcement', () => {
  it('needs an importer who may decide: an owner may, an owner of the other id shape may not', async () => {
    answers([{ role: 'owner' }]);
    await expect(assertMayImportOpenBills('c', A)).resolves.toBeUndefined();
    answers([{ role: 'owner' }]);
    await expect(assertMayImportOpenBills('c', BOT)).rejects.toThrow(/needs the owner role or above.*this account cannot decide approvals/);
  });
});

describe('the sole approver of a bank control', () => {
  it('is never such a user, and such a colleague does not end it', async () => {
    expect(await isSoleAtFloor('c', BOT)).toBe(false);
    answers([member(BOT)]);
    expect(await isSoleAtFloor('c', A)).toBe(true);
    answers([member(BOT), member(B, 'admin')]);
    expect(await isSoleAtFloor('c', A)).toBe(false);
  });
});

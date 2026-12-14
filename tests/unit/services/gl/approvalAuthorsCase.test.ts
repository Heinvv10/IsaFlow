/**
 * Wave 7 AAb (W20, migration 1064): the actor and author columns are TEXT and keep the spelling they were written
 * with, so the content-author refusal compares ids lower case (AAa breaker input a). An author stored upper-case is
 * still the decider, and a member whose id the roster spells upper-case is still an author, never an eligible approver.
 * The SQL decide refuses the same request (RA001, w7-aab-actor-columns-text); this pins the TypeScript half, which
 * words the refusal and counts who is left.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: vi.fn() }));

import { sql } from '@/lib/neon';
import { contentAuthorRefusal } from '@/modules/accounting/services/gl/approvalAuthors';

const OWNER = (id: string) => ({ user_id: id, role: 'owner', is_active: true, status: 'active', suspended_at: null });
const qualifies = (role: string) => role === 'owner';
const DECIDER = '6f1c2a9e-0b7d-4c3e-9a51-2d8e4f7b1c30';
const AUTHOR = 'b3e8d2c1-5a4f-4e9b-8c7d-1f2a3b4c5d6e';
const REQUESTER = '9d8c7b6a-1e2f-4a3b-9c4d-5e6f7a8b9c0d';

async function refusal(liveAuthors: string[], members: string[]): Promise<string | null> {
  vi.mocked(sql).mockResolvedValueOnce(members.map(OWNER) as never);
  return contentAuthorRefusal('c', DECIDER, {
    requester: REQUESTER, liveAuthors, snapshotAuthors: [], wasRequester: false,
    deciderRole: 'owner', enforced: true, documentType: 'supplier_invoice',
  } as never, 'owner', qualifies);
}

beforeEach(() => { vi.mocked(sql).mockReset(); });

describe('content authors compare lower case (AAb, 1064)', () => {
  it('the decider stored upper-case as an author is refused', async () => {
    expect(await refusal([DECIDER.toUpperCase()], [REQUESTER])).toMatch(/^You cannot approve this request: you authored/);
  });

  it('a member the roster spells upper-case who is an author is not counted as an eligible approver', async () => {
    const eligibleLeft = await refusal([DECIDER, AUTHOR], [REQUESTER, AUTHOR.toUpperCase()]);
    expect(eligibleLeft).toContain('No other member with the owner role or above qualifies');
    expect(await refusal([DECIDER], [REQUESTER, AUTHOR.toUpperCase()])).toContain('1 other member with the owner role');
  });

  it('a decider who authored nothing is not refused, whatever the spelling of the others', async () => {
    expect(await refusal([AUTHOR.toUpperCase()], [REQUESTER])).toBeNull();
    expect(sql).not.toHaveBeenCalled();
  });
});

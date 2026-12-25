/**
 * Two writers inserting the SAME company_users membership at the same instant. company_users is unique twice over the
 * pair: (company_id, user_id), the key the writers' ON CONFLICT names, and, since migration 1065,
 * company_users_company_id_lower_user_id_key (company_id, lower(user_id)). ON CONFLICT arbitrates only on the index it
 * names, so when both inserts pass its pre-check before either entry lands, the second waits on the first in the
 * other key and raises 23505 there once the first commits. That was a 500 for the losing writer. Through
 * insertCompanyMembership it retries once and ends as in the serial order:
 *   - accept vs accept (the two routes, or one route twice: a double click): one 200, the other the refusal it gets
 *     a moment later (POST /api/invite/<t> 404, POST /api/invitations/<t>/accept 410); the user is a member, the
 *     invitation accepted, the role the invitation's;
 *   - add-to-company vs accept: the accept 200; the add 200 (first) or its ALREADY_LINKED 409 (second);
 *   - add-to-company twice: one 200, one 409.
 * And an existing membership's role ends exactly as one accept leaves it (an owner stays owner). How the race is
 * forced: the helpers' header. Rounds go on until each writer of the pair has LOST a raced round (a 23505 on that key
 * seen on its pool), up to MAX_ROUNDS; every round must end consistent. Disposable fixture only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  companies, invitationRow, invite, legacyAccept, memberships, newAccept, pool, resetAdminLimit, seedUser, setup,
  teardown, type Answer,
} from './admin-delete-user-invitations.helpers';
import { adminAdd, gated, installGate, roleOf, uninstallGate } from './invite-accept-membership-twin-race.helpers';

const [HOME, RACE] = companies;
const MAX_ROUNDS = 100;
type Writer = 'legacy' | 'fresh' | 'admin';
const ACCEPT_REFUSED = { legacy: 404, fresh: 410 } as const;

beforeAll(async () => {
  await setup();
  await installGate(RACE);
}, 60000);
beforeEach(resetAdminLimit);
afterAll(async () => {
  try { await uninstallGate(); } finally { await teardown(); }
});

function call(w: Writer, u: { id: string }, token: string): () => Promise<Answer> {
  if (w === 'legacy') return () => legacyAccept(u.id, token);
  if (w === 'fresh') return () => newAccept(token);
  return () => adminAdd(u.id, RACE);
}

/** One gated round of `a` vs `b` on a new membership; asserts its end state; returns the writer that lost a race, if one did. */
async function round(a: Writer, b: Writer, n: number): Promise<Writer | null> {
  await resetAdminLimit();
  const u = await seedUser({ memberOf: [HOME] });
  const token = await invite(RACE, u.email, { gotrueUserId: u.id }); // role 'manager'
  const { answers: [ra, rb], seen } = await gated(call(a, u, token), call(b, u, token));
  const what = JSON.stringify({ round: n, seen, [`a:${a}`]: ra.body, [`b:${b}`]: rb.body });
  expect([ra.status, rb.status].filter((s) => s >= 500), what).toEqual([]);
  expect(await memberships(u.id), what).toBe(2);
  const accepts = [a, b].filter((w) => w !== 'admin');
  if (accepts.length > 0) {
    expect(await invitationRow(token), what).toEqual({ accepted_at: expect.any(Date) });
    expect(await roleOf(u.id, RACE), what).toBe('manager');
  } else {
    expect(await roleOf(u.id, RACE), what).toBe('viewer');
  }
  const status = { [a]: ra.status, [b]: rb.status };
  let loser: Writer | null = null;
  if (accepts.length === 2) {
    // One accepts; the other gets its serial-order refusal.
    const winner = ra.status === 200 ? 0 : 1;
    expect([ra.status, rb.status][winner], what).toBe(200);
    const other = [a, b][1 - winner] as 'legacy' | 'fresh';
    expect([ra.status, rb.status][1 - winner], what).toBe(ACCEPT_REFUSED[other]);
    if (seen.accept > 0) loser = other;
  } else if (accepts.length === 1) {
    expect(status[accepts[0]!], what).toBe(200);
    expect([200, 409], what).toContain(status.admin);
    if (seen.admin > 0) { expect(status.admin, what).toBe(409); loser = 'admin'; }
    if (seen.accept > 0) { expect(status.admin, what).toBe(200); loser = accepts[0]!; }
  } else {
    expect([ra.status, rb.status].sort(), what).toEqual([200, 409]);
    if (seen.admin > 0) loser = 'admin';
  }
  return loser;
}

describe.each([
  ['the two accept routes', 'legacy', 'fresh'],
  ['a double click on Accept (signed in)', 'legacy', 'legacy'],
  ['a double click on Accept (with a password)', 'fresh', 'fresh'],
  ['add-to-company vs an accept', 'admin', 'fresh'],
  ['add-to-company twice', 'admin', 'admin'],
] as const)('%s, inserting one new membership together', (_name, a, b) => {
  it('every round ends as the serial order would, never a 500, until each writer has lost a raced round', async () => {
    const lost = new Set<Writer>();
    let n = 0;
    while (n < MAX_ROUNDS && (!lost.has(a) || !lost.has(b))) {
      n += 1;
      const loser = await round(a, b, n);
      if (loser) lost.add(loser);
    }
    expect([...lost].sort(), `writers that lost a race into the case key in ${n} rounds`).toEqual([...new Set([a, b])].sort());
  }, 120000);
});

describe('an existing membership, both accept routes together', () => {
  it.each([
    ['an owner invited at a lesser role stays owner', 'owner', 'owner'],
    ['a viewer invited as manager ends manager, as one accept leaves it', 'viewer', 'manager'],
  ])('%s', async (_name, existing, expected) => {
    const u = await seedUser({ memberOf: [HOME] });
    await pool.query(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [RACE, u.id, existing]);
    const token = await invite(RACE, u.email, { gotrueUserId: u.id }); // role 'manager'
    const { answers: [legacy, fresh] } = await gated(() => legacyAccept(u.id, token), () => newAccept(token));
    const what = JSON.stringify({ legacy: legacy.body, fresh: fresh.body });
    expect([legacy.status, fresh.status].sort(), what).toEqual(legacy.status === 200 ? [200, 410] : [200, 404]);
    expect(await invitationRow(token)).toEqual({ accepted_at: expect.any(Date) });
    expect(await roleOf(u.id, RACE)).toBe(expected);
    expect(await memberships(u.id)).toBe(2);
  }, 30000);
});

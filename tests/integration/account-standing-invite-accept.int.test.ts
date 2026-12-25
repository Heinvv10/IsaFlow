/**
 * An account a platform admin has switched off (users standing: is_active false, a status other than 'active', or
 * suspended_at set; userAccountStatus.ts) gets nothing from an invitation link or the OAuth consent page:
 *   - POST /api/invitations/<t>/accept: 403 ACCOUNT_SUSPENDED after the password, no session cookie, no membership,
 *     the GoTrue session its sign-in opened ended (its refresh token refused), and the invitation still pending, so
 *     it works once the account is switched on again;
 *   - POST /api/invite/<t> (signed in): the same 403 (withUserAuth), pinned here beside it;
 *   - /oauth/authorize: the refusal message, no company names, no consent form;
 *   - GET /api/auth/2fa-status: 403.
 * An active account and a brand-new one (no users row yet) are unchanged. The standing is read where the row can be
 * seen: inside the invite-token transaction `users` reads as empty (requireActiveAccount's `reader`).
 * Disposable fixture only; GoTrue is the helpers' fetch stub.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  companies, invitationRow, invite, legacyAccept, memberships, newAccept, pool, seedUser, sessions, setup, teardown,
} from './admin-delete-user-invitations.helpers';
import { refresh } from '@/lib/auth/gotrue';
import { signSession } from './r-032-fake-gotrue.helpers';
import { SUSPENDED_ACCOUNT_ERROR } from '@/lib/auth/userAccountStatus';

const [HOME, OTHER] = companies;

beforeAll(setup, 60000);
afterAll(teardown);

const SWITCHED_OFF = [
  ['is_active = false', 'UPDATE users SET is_active = false WHERE id = $1'],
  ["status 'suspended'", "UPDATE users SET status = 'suspended' WHERE id = $1"],
  ['suspended_at set', 'UPDATE users SET suspended_at = now() WHERE id = $1'],
] as const;
const switchOn = (id: string) =>
  pool.query(`UPDATE users SET is_active = true, status = 'active', suspended_at = NULL WHERE id = $1`, [id]);
const sessionCookies = (setCookie: string[] | undefined) => (setCookie ?? []).filter((c) => /^sb-/.test(c));
/** The GoTrue sessions `userId`'s sign-ins opened, and whether each one's refresh token still renews. */
const renewable = async (userId: string) => Promise.all(sessions.filter((s) => s.userId === userId)
  .map((s) => refresh(s.refresh).then(() => true, () => false)));

/** /oauth/authorize's getServerSideProps for `userId`'s session, with no OAuth query at all. */
async function authorizePage(userId: string): Promise<{ props?: { ok: boolean; error?: string; companies?: unknown } }> {
  const { getServerSideProps } = await import('../../pages/oauth/authorize');
  const token = await signSession(userId, crypto.randomUUID(), 'aal2');
  const ctx = {
    req: { headers: { cookie: `sb-access-token=${token}` } },
    res: { setHeader: () => undefined },
    query: {}, resolvedUrl: '/oauth/authorize',
  };
  return (await (getServerSideProps as unknown as (c: unknown) => Promise<unknown>)(ctx)) as { props?: { ok: boolean; error?: string } };
}

/** GET /api/auth/2fa-status for `userId`'s session. */
async function twoFactorStatus(userId: string): Promise<{ status: number; body: { error?: { code?: string } } }> {
  const route = (await import('../../pages/api/auth/2fa-status')).default;
  const token = await signSession(userId, crypto.randomUUID(), 'aal2');
  const out = { status: 200, body: {} as { error?: { code?: string } } };
  const res = {
    status(c: number) { out.status = c; return res; },
    json(b: { error?: { code?: string } }) { out.body = b; return res; },
    setHeader() { return res; },
  } as unknown as NextApiResponse;
  const req = { method: 'GET', headers: { cookie: `sb-access-token=${token}` }, cookies: {} } as unknown as NextApiRequest;
  await (route as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<unknown>)(req, res);
  return out;
}

describe('POST /api/invitations/<token>/accept', () => {
  it.each(SWITCHED_OFF)('%s: 403, no session, nothing stored; the invitation then works once switched on', async (_s, off) => {
    const u = await seedUser({ memberOf: [HOME] });
    const token = await invite(OTHER, u.email, { gotrueUserId: u.id });
    await pool.query(off, [u.id]);

    const refused = await newAccept(token);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.error).toEqual({ ...SUSPENDED_ACCOUNT_ERROR });
    expect(sessionCookies(refused.setCookie)).toEqual([]);
    expect(await memberships(u.id)).toBe(1);
    expect(await invitationRow(token)).toEqual({ accepted_at: null });
    expect(await renewable(u.id)).toEqual([false]);

    await switchOn(u.id);
    const accepted = await newAccept(token);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(sessionCookies(accepted.setCookie)).not.toEqual([]);
    expect(await memberships(u.id)).toBe(2);
    expect(await invitationRow(token)).toEqual({ accepted_at: expect.any(Date) });
    expect(await renewable(u.id)).toEqual([false, true]);
  }, 20000);

  it('an active account: 200, a session, the membership', async () => {
    const u = await seedUser({ memberOf: [HOME] });
    const token = await invite(OTHER, u.email, { gotrueUserId: u.id });
    const answer = await newAccept(token);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(sessionCookies(answer.setCookie)).not.toEqual([]);
    expect(await memberships(u.id)).toBe(2);
  });

  it('a brand-new account (no users row yet): 200, a session, the membership', async () => {
    const email = `standing-new-${crypto.randomUUID()}@test.local`;
    const token = await invite(OTHER, email);
    const answer = await newAccept(token);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(sessionCookies(answer.setCookie)).not.toEqual([]);
    const { rows } = await pool.query('SELECT count(*)::int n FROM company_users cu JOIN users u ON u.id = cu.user_id WHERE u.email = $1 AND cu.company_id = $2', [email, OTHER]);
    expect(rows[0].n).toBe(1);
  });
});

describe('POST /api/invite/<token> (signed in)', () => {
  it('a switched-off account: 403, nothing stored, the invitation still pending', async () => {
    const u = await seedUser({ memberOf: [HOME] });
    const token = await invite(OTHER, u.email, { gotrueUserId: u.id });
    await pool.query(SWITCHED_OFF[0][1], [u.id]);
    const answer = await legacyAccept(u.id, token);
    expect(answer.status, JSON.stringify(answer.body)).toBe(403);
    expect(answer.body.error?.code).toBe(SUSPENDED_ACCOUNT_ERROR.code);
    expect(await memberships(u.id)).toBe(1);
    expect(await invitationRow(token)).toEqual({ accepted_at: null });
  });
});

describe('/oauth/authorize', () => {
  it.each(SWITCHED_OFF)('%s: the refusal, and nothing of the account', async (_s, off) => {
    const u = await seedUser({ memberOf: [HOME] });
    await pool.query(off, [u.id]);
    expect(await authorizePage(u.id)).toEqual({ props: { ok: false, error: SUSPENDED_ACCOUNT_ERROR.message } });
  });

  it('an active account, and one with no users row yet, pass the gate (to the next check: the missing client_id)', async () => {
    const u = await seedUser({ memberOf: [HOME] });
    expect(await authorizePage(u.id)).toEqual({ props: { ok: false, error: 'Missing client_id' } });
    expect(await authorizePage(crypto.randomUUID())).toEqual({ props: { ok: false, error: 'Missing client_id' } });
  });
});

describe('GET /api/auth/2fa-status', () => {
  it('a switched-off account: 403; an active one: its factors', async () => {
    const off = await seedUser({ memberOf: [HOME] });
    await pool.query(SWITCHED_OFF[0][1], [off.id]);
    const refused = await twoFactorStatus(off.id);
    expect(refused.status).toBe(403);
    expect(refused.body.error?.code).toBe(SUSPENDED_ACCOUNT_ERROR.code);

    const on = await seedUser({ memberOf: [HOME] });
    const answer = await twoFactorStatus(on.id);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  });
});

/**
 * A sign-in route that proves a password (or a code) and then still refuses ends the GoTrue session it opened, and
 * only that one (endRefusedSession.ts: /logout scope local). After each refusal the refused session's refresh token
 * no longer renews, and a session the same person already held on another device still does: for an ACTIVE person
 * (a QA login on the wrong server, an invitation accept that owes a second factor) that is the guarantee; for a
 * switched-off one (login, refresh, the second-factor step) the refused session is closed. GoTrue is the helpers'
 * stub, which issues a session per sign-in and honours /logout and the refresh grant; dev GoTrue answers the same way
 * (.proof/gotrue-logout-proof.out on the PR's branch). Disposable fixture only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  companies, invitationRow, invite, memberships, mfaUsers, newAccept, pool, seedUser, sessions, setup, teardown,
} from './admin-delete-user-invitations.helpers';
import { refresh, signIn } from '@/lib/auth/gotrue';

const [HOME, OTHER] = companies;

beforeAll(setup, 60000);
afterAll(teardown);

const switchOff = (id: string) => pool.query('UPDATE users SET is_active = false WHERE id = $1', [id]);
/** Whether each of `userId`'s GoTrue sessions, oldest first, still renews. */
const renewable = async (userId: string) => Promise.all(sessions.filter((s) => s.userId === userId)
  .map((s) => refresh(s.refresh).then(() => true, () => false)));
/** A session the person already holds elsewhere (another device): signed in straight at GoTrue. */
const existingSession = (email: string) => signIn(email, 'their-own-password');

let ipSeq = 0;
async function call(path: string, body: unknown, cookies: Record<string, string> = {}) {
  const route = (await import(`../../pages/api/auth/${path}`)).default as (q: NextApiRequest, s: NextApiResponse) => Promise<unknown>;
  ipSeq += 1;
  const headers = new Map<string, unknown>();
  const out = { status: 200, body: {} as { error?: { code?: string } } };
  const res = {
    status(c: number) { out.status = c; return res; },
    json(b: { error?: { code?: string } }) { out.body = b; return res; },
    setHeader(k: string, v: unknown) { headers.set(k.toLowerCase(), v); return res; },
    getHeader(k: string) { return headers.get(k.toLowerCase()); },
    end() { return res; },
  } as unknown as NextApiResponse;
  const req = {
    method: 'POST', url: `/api/auth/${path}`, body, cookies,
    headers: { cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ') },
    socket: { remoteAddress: `10.87.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}` },
  } as unknown as NextApiRequest;
  await route(req, res);
  return { ...out, setCookie: ([] as unknown[]).concat(headers.get('set-cookie') ?? []).map(String) };
}
const cookieValue = (setCookie: string[], name: string) =>
  setCookie.find((c) => c.startsWith(`${name}=`))?.split(';')[0].slice(name.length + 1);

describe('an ACTIVE person: the refusal ends only the session it opened', () => {
  it('POST /api/auth/login, a QA login on a server that is not dev/CI: 401, its session ended, the other one renews', async () => {
    const u = await seedUser({ email: `golden-slot-${Math.floor(Math.random() * 1e9)}@isaflow.dev` });
    await existingSession(u.email);
    const answer = await call('login', { email: u.email, password: 'their-own-password' });
    expect([answer.status, answer.body.error?.code]).toEqual([401, 'INVALID_CREDENTIALS']);
    expect(await renewable(u.id)).toEqual([true, false]);
  });

  it('POST /api/invitations/<t>/accept owing a second factor: 401, nothing stored, its session ended, the other one renews', async () => {
    const u = await seedUser({ memberOf: [HOME] });
    mfaUsers.add(u.id);
    await existingSession(u.email);
    const token = await invite(OTHER, u.email, { gotrueUserId: u.id });
    const answer = await newAccept(token);
    expect([answer.status, answer.body.error?.code]).toEqual([401, 'MFA_REQUIRED']);
    expect(await memberships(u.id)).toBe(1);
    expect(await invitationRow(token)).toEqual({ accepted_at: null });
    expect(await renewable(u.id)).toEqual([true, false]);
  });
});

describe('a switched-off account: the refused session is closed', () => {
  it('POST /api/auth/login: 403, no session cookie, its session ended', async () => {
    const u = await seedUser({ memberOf: [HOME] });
    await existingSession(u.email);
    await switchOff(u.id);
    const answer = await call('login', { email: u.email, password: 'their-own-password' });
    expect([answer.status, answer.body.error?.code]).toEqual([403, 'ACCOUNT_SUSPENDED']);
    expect(answer.setCookie.filter((c) => c.startsWith('sb-'))).toEqual([]);
    // scope local: the earlier session is not ended by this refusal (for a switched-off account either is fine).
    expect(await renewable(u.id)).toEqual([true, false]);
  });

  it('POST /api/auth/refresh: 403, cookies cleared, the session ended at GoTrue', async () => {
    const u = await seedUser({ memberOf: [HOME] });
    const held = await existingSession(u.email);
    await switchOff(u.id);
    const answer = await call('refresh', {}, { 'sb-refresh-token': held.refresh_token });
    expect([answer.status, answer.body.error?.code]).toEqual([403, 'ACCOUNT_SUSPENDED']);
    expect(await renewable(u.id)).toEqual([false]);
  });

  it('POST /api/auth/2fa-challenge after the password: 403, the pending session ended, its cookie dropped', async () => {
    const u = await seedUser({ memberOf: [HOME] });
    mfaUsers.add(u.id);
    const login = await call('login', { email: u.email, password: 'their-own-password' });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const pending = cookieValue(login.setCookie, 'sb-pending-mfa');
    expect(pending).toBeTruthy();
    await switchOff(u.id);
    const answer = await call('2fa-challenge', { factor_id: `f-${u.id}`, code: '123456' }, { 'sb-pending-mfa': pending! });
    expect([answer.status, answer.body.error?.code]).toEqual([403, 'ACCOUNT_SUSPENDED']);
    expect(cookieValue(answer.setCookie, 'sb-pending-mfa') ?? 'not cleared').toBe('');
    expect(await renewable(u.id)).toEqual([false]);
  });
});

/**
 * A double click on Accept sends ONE accept request, so the page can only ever show that request's answer. Of two
 * accepts racing on the server, the loser answers 404 / 410 (tests/integration/invite-accept-membership-twin-race),
 * and a page showing that refusal would tell a person who is in that they are not. Both pages disable the button
 * from the first click until the answer is handled:
 *   - /accept-invite: onSubmit sets `submitting` (pages/accept-invite.tsx:46), the button is disabled={submitting}
 *     (:146), and after a success it stays disabled through the navigation;
 *   - /invite/<t>: handleAccept sets pageState 'accepting' (pages/invite/[token].tsx:86), the button is
 *     disabled={pageState === 'accepting'} (:243), and on success the card with the button is gone (:196).
 * The POST is held open here while the second click lands; then it answers success, and the success is what shows.
 * After the success, /accept-invite keeps its button disabled until the navigation has happened (a click in that
 * moment would send an accept the server now refuses), and /invite/<t> shows the welcome card without the button.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';

const push = vi.fn(async () => true);
let query: Record<string, string> = {};
vi.mock('next/router', () => ({ useRouter: () => ({ query, isReady: true, replace: vi.fn(), push }) }));
vi.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import InvitePage from '../../../pages/invite/[token]';
import AcceptInvitePage from '../../../pages/accept-invite';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); push.mockClear(); });

/** fetch: `get(url)` answers reads; every POST is recorded and held until `answer()` (one answer for all). */
function stubFetch(get: (url: string) => Response) {
  const posts: string[] = [];
  let answer: (r: Response) => void = () => undefined;
  const held = new Promise<Response>((resolve) => { answer = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (init?.method === 'POST') { posts.push(url); return (await held).clone(); }
    return get(url);
  }));
  return { posts, answer: (r: Response) => answer(r) };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('a double click on Accept', () => {
  it('/invite/<t> (signed in): one POST, and the success is what shows', async () => {
    query = { token: 'dbl-token' };
    document.cookie = `isaflow_csrf=${'c'.repeat(32)}`;
    const f = stubFetch((url) => {
      if (url.startsWith('/api/invite/')) {
        return json({ data: { email: 'i***@test.local', companyName: 'Probe Co', role: 'viewer', invitedBy: 'Someone' } });
      }
      if (url === '/api/auth/me') return json({ data: { user: { id: 'u-1', email: 'invitee@test.local' } } });
      return json({}, 401);
    });

    const { findByText, findByRole, queryByRole } = render(<InvitePage />);
    const join = await findByRole('button', { name: /Join Probe Co/ });
    fireEvent.click(join);
    await waitFor(() => expect(f.posts).toHaveLength(1));
    const busy = await findByRole('button', { name: /Joining/ });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(busy);
    fireEvent.click(busy);
    expect(f.posts).toEqual(['/api/invite/dbl-token']);

    f.answer(json({ success: true, data: { companyId: 'co-1' } }));
    expect(await findByText('Welcome Aboard!')).not.toBeNull();
    expect(queryByRole('button', { name: /Join|Joining/ })).toBeNull();
    expect(f.posts).toHaveLength(1);
    // The page redirects 1.5 s after accepting; let it fire here, not inside a later test.
    await waitFor(() => expect(push).toHaveBeenCalledWith('/accounting'), { timeout: 3000 });
  });

  it('/accept-invite (with a password): one POST, and the success navigation is what follows', async () => {
    query = { token: 'dbl-token-2' };
    const f = stubFetch(() => json({ success: true, data: { email: 'i***@test.local', role: 'viewer', company_name: 'Probe Co' } }));

    const { findByText, container } = render(<AcceptInvitePage />);
    await findByText(/Join Probe Co/);
    fireEvent.change(container.querySelector('input[type="password"]')!, { target: { value: 'a-new-password-2026' } });
    const button = container.querySelector('button[type="submit"]') as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(f.posts).toHaveLength(1));
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe('Accepting…');
    fireEvent.click(button);
    fireEvent.click(button);
    expect(f.posts).toEqual(['/api/invitations/dbl-token-2/accept']);

    f.answer(json({ success: true, data: { userId: 'u-1', companyId: 'co-1' } }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/accounting'));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(f.posts).toHaveLength(1);
  });
});

describe('after a successful accept', () => {
  it('/accept-invite: the button stays disabled while the page navigates away; a click sends nothing', async () => {
    query = { token: 'after-ok-token' };
    let arrive: (v: boolean) => void = () => undefined;
    push.mockImplementationOnce(() => new Promise<boolean>((resolve) => { arrive = resolve; }));
    const f = stubFetch(() => json({ success: true, data: { email: 'i***@test.local', role: 'viewer', company_name: 'Probe Co' } }));

    const { findByText, container } = render(<AcceptInvitePage />);
    await findByText(/Join Probe Co/);
    fireEvent.change(container.querySelector('input[type="password"]')!, { target: { value: 'a-new-password-2026' } });
    const button = container.querySelector('button[type="submit"]') as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(f.posts).toHaveLength(1));
    f.answer(json({ success: true, data: { userId: 'u-1', companyId: 'co-1' } }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/accounting'));

    // Accepted, the navigation still on its way: the button is not offered again.
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe('Accepting…');
    fireEvent.click(button);
    expect(f.posts).toHaveLength(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    arrive(true);
  });
});

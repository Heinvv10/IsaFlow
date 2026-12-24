/**
 * A create with no answer is still warned about after a sign-out the user did not choose: for the same user in the same
 * company, for 24 hours, and from a mark that holds only the time and the request key. Nothing of the invoice stays in
 * the browser, a chosen sign-out leaves nothing, and the next session of anyone else removes it.
 */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSentCreates } from '@/components/accounting/customer-invoices/useSentCreates';
import { UnansweredCreateNotice } from '@/components/accounting/customer-invoices/NewInvoiceParts';
import { clearTenantClientState } from '@/lib/auth/clearTenantClientState';
import { dropOtherSentCreates, invoiceDraftGeneration, invoiceDraftKey, sentCreatePrefix, writeInvoiceDraft } from '@/lib/invoiceDrafts';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: { token: 't' }, isReady: true, push: vi.fn(), replace: vi.fn(), pathname: '/' }) }));
const authState = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('@/contexts/AuthContext', async (orig) => {
  const real = await orig<typeof import('@/contexts/AuthContext')>();
  return { ...real, useAuth: () => authState.value ?? real.useAuth() };
});

import { CompanyProvider } from '@/contexts/CompanyContext';
import InvitePage from '../../../pages/invite/[token]';

const KEY = invoiceDraftKey('co-1', 'u-1');
const HOUR = 60 * 60 * 1000;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); authState.value = null; });

/** Everything this browser holds, keys and values, as raw text. */
const raw = () => Object.entries({ ...localStorage }).map(([k, v]) => `${k}=${String(v)}`).join('\n');
const invoiceEntries = () => Object.keys(localStorage).filter((k) => k.startsWith('isaflow:invoice-draft:'));
const tab = (key = KEY) => renderHook(() => useSentCreates(key));
/** A draft on the device and one create of it that got no answer, both naming the customer and the amount. */
function lostSend() {
  writeInvoiceDraft(KEY, { data: { form: { notes: 'Acme Trading' }, lines: [{ unitPrice: 98765.43 }] }, savedAt: Date.now() }, invoiceDraftGeneration());
  const page = tab();
  let sent!: ReturnType<typeof page.result.current.start>;
  act(() => { sent = page.result.current.start(invoiceDraftGeneration(), 'request-key', 'Acme Trading, R 98765.43'); });
  act(() => { sent.settle('unknown'); });
  return { page, sent };
}
const forcedSignOut = () => { cleanup(); act(() => { clearTenantClientState(); }); };
const plantMark = (data: unknown, savedAt = Date.now(), id = 'mark') =>
  localStorage.setItem(sentCreatePrefix(KEY) + id, JSON.stringify({ data, savedAt }));

describe('after a forced sign-out', () => {
  it('only the time and the request key are kept, and nothing of the invoice', () => {
    const before = Date.now();
    const { sent } = lostSend();
    forcedSignOut();
    expect(invoiceEntries()).toEqual([`${sentCreatePrefix(KEY)}${sent.id}`]);
    const kept = JSON.parse(localStorage.getItem(invoiceEntries()[0]!)!) as { savedAt: number };
    expect(kept).toEqual({ data: { key: 'request-key' }, savedAt: kept.savedAt });
    expect(kept.savedAt).toBeGreaterThanOrEqual(before);
    expect(raw()).not.toMatch(/Acme|98765\.43|what|notes|lines/);
  });

  it('the same user in the same company is warned, in words that need no customer name', () => {
    const { sent } = lostSend();
    forcedSignOut();
    clearTenantClientState(); // the sign-in page clears again, and the sign-in itself once more
    const next = tab();
    expect(next.result.current.unanswered).toEqual([{ id: sent.id, sentAt: expect.any(Number), key: 'request-key' }]);
    render(<UnansweredCreateNotice sent={next.result.current.unanswered} onDismiss={() => undefined} />);
    const said = screen.getByRole('alert').textContent!;
    expect(said).toMatch(/No confirmation received for the invoice sent to be created: \d.*The invoice may already exist/);
    expect(said).not.toMatch(/undefined|Acme|98765/);
  });

  it.each([['another user', 'co-1', 'u-2'], ['the same user in another company', 'co-2', 'u-1']])(
    '%s is not warned', (_who, company, user) => {
      lostSend();
      forcedSignOut();
      expect(tab(invoiceDraftKey(company, user)).result.current.unanswered).toHaveLength(0);
    });

  it.each([
    ['another user', 'co-1', 'u-2', 0],
    ['the same user in another company', 'co-2', 'u-1', 0],
    ['the same user in the same company', 'co-1', 'u-1', 1],
  ])('once a session of %s begins, %s / %s finds %i kept entries in storage', async (_who, company, user, left) => {
    lostSend();
    forcedSignOut();
    authState.value = { isAuthenticated: true, loading: false, user: { id: user, role: 'owner' } };
    const fetched = vi.fn(async (u: unknown) => (String(u).includes('user-companies')
      ? json({ success: true, data: { items: [{ companyId: company, companyName: 'C', role: 'owner' }], activeCompanyId: company } })
      : json({ success: true, data: { id: company, name: 'C' } })));
    vi.stubGlobal('fetch', fetched);
    render(<CompanyProvider><span /></CompanyProvider>);
    await waitFor(() => expect(fetched.mock.calls.some(([u]) => String(u).includes(`companies?id=${company}`))).toBe(true));
    expect(invoiceEntries()).toHaveLength(left);
  });

  it.each([['another user', 'u-2', 0], ['the same user', 'u-1', 1]])(
    'when the companies of %s cannot be loaded, %s finds %i kept entries in storage', async (_who, user, left) => {
      lostSend();
      forcedSignOut();
      authState.value = { isAuthenticated: true, loading: false, user: { id: user, role: 'owner' } };
      const fetched = vi.fn(async (_url: unknown) => new Response('{}', { status: 500 }));
      vi.stubGlobal('fetch', fetched);
      render(<CompanyProvider><span /></CompanyProvider>);
      await waitFor(() => expect(fetched.mock.calls.some(([u]) => String(u).includes('user-companies'))).toBe(true));
      expect(invoiceEntries()).toHaveLength(left);
    });

  it('a mark written before this change loses its name and amount, and one from before keys keeps its time', () => {
    plantMark({ key: 'k', what: 'Acme Trading, R 98765.43' }, Date.now(), 'named');
    plantMark(true, Date.now(), 'old');
    act(() => { clearTenantClientState(); });
    expect(raw()).not.toMatch(/Acme|98765\.43|what/);
    expect(tab().result.current.unanswered.map((c) => [c.id, c.key]).sort()).toEqual([['named', 'k'], ['old', undefined]]);
  });

  it('the kept mark expires after 24 hours, and is then removed', () => {
    plantMark({ key: 'young' }, Date.now() - 24 * HOUR + 60_000, 'young');
    plantMark({ key: 'old' }, Date.now() - 24 * HOUR - 1, 'old');
    act(() => { clearTenantClientState(); });
    expect(tab().result.current.unanswered.map((c) => c.key)).toEqual(['young']);
    expect(raw()).not.toMatch(/"old"/);
    cleanup();
    vi.useFakeTimers({ now: Date.now() + HOUR });
    try {
      expect(tab().result.current.unanswered).toHaveLength(0);
      expect(invoiceEntries()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Read straight from storage: reading through the hook would remove an expired mark itself and hide a kept one.
  it('the clean-up removes an expired mark instead of keeping it cut down', () => {
    const past = Date.now() - 24 * HOUR - 1;
    plantMark({ key: 'named', what: 'Acme Trading, R 98765.43' }, past, 'named');
    plantMark({ key: 'bare' }, past, 'bare');
    plantMark(true, past, 'keyless');
    plantMark({ key: 'young' }, Date.now(), 'young');
    act(() => { clearTenantClientState(); });
    expect(invoiceEntries()).toEqual([`${sentCreatePrefix(KEY)}young`]);
  });

  it('a mark from before request keys lasts 24 hours too', () => {
    plantMark(true, Date.now() - 24 * HOUR + 60_000, 'young');
    plantMark(true, Date.now() - 24 * HOUR - 1, 'old');
    expect(tab().result.current.unanswered.map((c) => c.id)).toEqual(['young']);
    expect(invoiceEntries()).toEqual([`${sentCreatePrefix(KEY)}young`]);
  });

  it.each([
    ['Dismiss', (page: ReturnType<typeof lostSend>['page']) => { page.result.current.dismiss(); }],
  ])('%s removes the kept mark too', (_how, remove) => {
    lostSend();
    forcedSignOut();
    const next = tab();
    act(() => { remove(next); });
    expect(invoiceEntries()).toEqual([]);
  });

  it('an answer that still arrives for the create removes the kept mark', () => {
    const page = tab();
    let sent!: ReturnType<typeof page.result.current.start>;
    act(() => { sent = page.result.current.start(invoiceDraftGeneration(), 'request-key'); });
    act(() => { clearTenantClientState(); });
    expect(invoiceEntries()).toHaveLength(1);
    act(() => { sent.settle('created'); });
    expect(invoiceEntries()).toEqual([]);
  });
});

describe('the removal at the start of a session', () => {
  it.each([
    ['before the company is known', undefined, ['own-here', 'own-elsewhere']],
    ['once the company is known', 'co-1', ['own-here']],
  ])('%s takes only marks, never a draft', (_when, company, left) => {
    const drafts = [KEY, invoiceDraftKey('co-2', 'u-1'), invoiceDraftKey('co-1', 'u-2')];
    for (const key of drafts) localStorage.setItem(key, '{"savedAt":1,"data":{}}');
    const marks = {
      'own-here': KEY, 'own-elsewhere': invoiceDraftKey('co-2', 'u-1'), 'another-user': invoiceDraftKey('co-1', 'u-2'),
    };
    for (const [id, key] of Object.entries(marks)) localStorage.setItem(sentCreatePrefix(key) + id, '{"savedAt":1,"data":true}');
    dropOtherSentCreates('u-1', company);
    expect(invoiceEntries().filter((k) => !k.includes(':sent:')).sort()).toEqual([...drafts].sort());
    expect(invoiceEntries().filter((k) => k.includes(':sent:')).map((k) => k.split(':').pop()).sort()).toEqual([...left].sort());
  });
});

describe('a chosen sign-out from the invitation page', () => {
  it('leaves no draft and no mark', async () => {
    plantMark({ key: 'k' }, Date.now(), 'live');
    plantMark({ key: 'k2' }, Date.now(), 'kept'); // one a forced sign-out kept
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload, pathname: '/invite/t' });
    vi.stubGlobal('fetch', vi.fn(async (u: unknown) => {
      if (String(u).includes('/api/auth/logout')) return json({ success: true, data: {} });
      if (String(u).includes('/api/auth/me')) return json({ success: true, data: { user: { id: 'u-1', email: 'someone@example.test' } } });
      return json({ success: true, data: { email: 'o***@other.test', companyName: 'Other Co', role: 'admin', invitedBy: 'Owner' } });
    }));
    render(<InvitePage />);
    fireEvent.click(await screen.findByRole('button', { name: /sign out and continue/i }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(invoiceEntries()).toEqual([]);
  });
});

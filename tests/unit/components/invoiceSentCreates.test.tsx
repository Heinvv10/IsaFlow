/**
 * The marks of creates sent and not yet answered (useSentCreates): each stays with its own user and company, only a
 * mark this code wrote is read, and the page that sent a create warns even when the mark is gone.
 */
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KEY_REUSE_MS, useSentCreates } from '@/components/accounting/customer-invoices/useSentCreates';
import { UnansweredCreateNotice } from '@/components/accounting/customer-invoices/NewInvoiceParts';
import { clearInvoiceDrafts, invoiceDraftGeneration, invoiceDraftKey, sentCreatePrefix } from '@/lib/invoiceDrafts';

const KEY = invoiceDraftKey('co-1', 'u-1');
beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); localStorage.clear(); });

const tab = (key: string | null = KEY) => renderHook(({ k }: { k: string | null }) => useSentCreates(k), { initialProps: { k: key } });
/** Each call sends another invoice unless `body` repeats one. */
let bodies = 0;
const send = (t: ReturnType<typeof tab>, body = `body ${++bodies}`) => {
  let sent!: ReturnType<ReturnType<typeof useSentCreates>['start']>;
  act(() => { sent = t.result.current.start(invoiceDraftGeneration(), body); });
  return sent;
};
const lose = (sent: ReturnType<typeof send>) => act(() => { sent.settle('unknown'); });
const storageChanged = () => act(() => { window.dispatchEvent(new StorageEvent('storage')); });

describe('whose mark it is', () => {
  it.each([['another user', invoiceDraftKey('co-1', 'u-2')], ['another company', invoiceDraftKey('co-2', 'u-1')]])(
    'a mark of %s is not reported', (_who, theirs) => {
      send(tab(theirs));
      expect(tab().result.current.unanswered).toHaveLength(0);
      expect(tab(theirs).result.current.unanswered).toHaveLength(1);
    });

  it('a create held in memory stays with the company it was sent under', () => {
    const page = tab();
    const sent = send(page);
    lose(sent);
    page.rerender({ k: invoiceDraftKey('co-2', 'u-1') });
    expect(page.result.current.unanswered).toHaveLength(0);
    page.rerender({ k: KEY });
    expect(page.result.current.unanswered).toHaveLength(1);
  });

  it.each([['not JSON', 'x'], ['no time', '{"data":true}'], ['other data', '{"data":false,"savedAt":1}']])(
    'an entry that is not a mark (%s) is not reported', (_what, value) => {
      localStorage.setItem(`${sentCreatePrefix(KEY)}odd`, value);
      expect(tab().result.current.unanswered).toHaveLength(0);
    });
});

describe('the mark is gone before the answer is lost', () => {
  it.each([
    ['another tab dismissed it', () => { const other = tab(); act(() => { other.result.current.dismiss(); }); }],
    ['another tab signed out', () => { act(() => { clearInvoiceDrafts(); }); }],
  ])('%s: the page that sent it still warns, until dismissed there', (_how, remove) => {
    const page = tab();
    const sent = send(page);
    remove();
    expect(localStorage.getItem(sentCreatePrefix(KEY) + sent.id)).toBeNull();
    lose(sent);
    expect(page.result.current.unanswered.map((c) => c.id)).toEqual([sent.id]);
    act(() => { page.result.current.dismiss(); });
    expect(page.result.current.unanswered).toHaveLength(0);
  });

  it('dismissed in another tab after the answer was lost: the sending page keeps its warning', () => {
    const page = tab();
    const sent = send(page);
    lose(sent);
    const other = tab();
    act(() => { other.result.current.dismiss(); });
    storageChanged();
    expect(page.result.current.unanswered).toHaveLength(1);
  });
});

describe('several', () => {
  it('Dismiss forgets every one of them', () => {
    const page = tab();
    for (const sent of [send(page), send(page)]) lose(sent);
    expect(page.result.current.unanswered).toHaveLength(2);
    act(() => { page.result.current.dismiss(); });
    expect(page.result.current.unanswered).toHaveLength(0);
    expect(tab().result.current.unanswered).toHaveLength(0);
  });

  it.each([
    [1, 'No confirmation received for the invoice sent to be created', 'The invoice may already exist', 'creating it again'],
    [2, 'No confirmation received for 2 invoices sent to be created', 'The invoices may already exist', 'creating them again'],
  ])('%i: says so without promising an answer', (n, first, second, third) => {
    render(<UnansweredCreateNotice sent={Array.from({ length: n }, (_, i) => ({ sentAt: i }))} onDismiss={() => undefined} />);
    const text = screen.getByRole('alert').textContent;
    for (const part of [first, second, third]) expect(text).toContain(part);
    expect(text).not.toMatch(/yet/i);
  });
});

describe('the key of a retry', () => {
  it('is the unanswered create\'s, for the same body, also in another tab', () => {
    const page = tab();
    const first = send(page, 'same');
    expect(send(tab(), 'same').id).toBe(first.id); // still out
    lose(first);
    expect(send(tab(), 'same').id).toBe(first.id);
    expect(send(tab(), 'different').id).not.toBe(first.id);
  });

  it('stays with its own user and company', () => {
    const first = send(tab(), 'same');
    expect(send(tab(invoiceDraftKey('co-2', 'u-1')), 'same').id).not.toBe(first.id);
    expect(send(tab(invoiceDraftKey('co-1', 'u-2')), 'same').id).not.toBe(first.id);
  });

  it.each([[KEY_REUSE_MS - 1, true], [KEY_REUSE_MS, false]])('%i ms after the first send: reused %s', (age, reused) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 4, 10, 0));
    const page = tab();
    const first = send(page, 'same');
    lose(first);
    vi.setSystemTime(Date.now() + age);
    const retry = send(page, 'same');
    expect(retry.id === first.id).toBe(reused);
    vi.useRealTimers();
  });

  it('keeps the first send\'s time, so retries do not stretch the key\'s life', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 4, 10, 0));
    const page = tab();
    const first = send(page, 'same');
    lose(first);
    vi.setSystemTime(Date.now() + KEY_REUSE_MS - 1_000);
    lose(send(page, 'same'));
    vi.setSystemTime(Date.now() + 2_000);
    expect(send(page, 'same').id).not.toBe(first.id);
    vi.useRealTimers();
  });

  it('survives a full storage, on this page', () => {
    const write = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    const page = tab();
    const first = send(page, 'same');
    lose(first);
    expect(send(page, 'same').id).toBe(first.id);
    write.mockRestore();
  });

  it('a mark from before keys carried a body hash is still a warning, and is never reused', () => {
    localStorage.setItem(`${sentCreatePrefix(KEY)}old`, JSON.stringify({ data: true, savedAt: Date.now() }));
    const page = tab();
    expect(page.result.current.unanswered.map((c) => c.id)).toEqual(['old']);
    expect(send(page, 'same').id).not.toBe('old');
  });

  it.each([['created', 0], ['refused', 1], ['unknown', 1]] as const)('a retry that is %s leaves %i warnings', (outcome, left) => {
    const page = tab();
    lose(send(page, 'same'));
    const retry = send(page, 'same');
    act(() => { retry.settle(outcome); });
    expect(page.result.current.unanswered).toHaveLength(left);
  });
});

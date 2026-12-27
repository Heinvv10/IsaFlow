/**
 * The marks of creates sent and not yet answered (useSentCreates): each stays with its own user and company, only a
 * mark this code wrote is read, and the page that sent a create warns even when the mark is gone.
 */
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSentCreates } from '@/components/accounting/customer-invoices/useSentCreates';
import { KEY_ANSWERS_MS } from '@/lib/idempotency/keyLifetime';
import { UnansweredCreateNotice } from '@/components/accounting/customer-invoices/NewInvoiceParts';
import { clearInvoiceDrafts, invoiceDraftGeneration, invoiceDraftKey, sentCreatePrefix } from '@/lib/invoiceDrafts';

const KEY = invoiceDraftKey('co-1', 'u-1');
beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); localStorage.clear(); });

const tab = (key: string | null = KEY) => renderHook(({ k }: { k: string | null }) => useSentCreates(k), { initialProps: { k: key } });
/** Each call sends another request unless `requestKey` repeats one. */
let requests = 0;
const send = (t: ReturnType<typeof tab>, requestKey = `key ${++requests}`) => {
  let sent!: ReturnType<ReturnType<typeof useSentCreates>['start']>;
  act(() => { sent = t.result.current.start(invoiceDraftGeneration(), requestKey); });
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

describe('what a mark says', () => {
  const plant = (id: string, data: unknown, savedAt = 1) => localStorage.setItem(sentCreatePrefix(KEY) + id, JSON.stringify({ data, savedAt }));

  it('two marks kept before keys are two invoices, not one', () => {
    plant('first', true, Date.now()); // a mark without a key lasts 24 hours
    plant('second', true, Date.now());
    expect(tab().result.current.unanswered.map((c) => c.id).sort()).toEqual(['first', 'second']);
  });

  it.each([['a number', 7], ['an object', { text: 'x' }]])('a name that is %s is not taken as one', (_as, what) => {
    plant('odd', { key: 'k', what });
    expect(tab().result.current.unanswered).toEqual([{ id: 'odd', sentAt: 1, key: 'k' }]);
  });

  it('Dismiss leaves the mark of a create still waiting, so a later visit reports it', () => {
    const page = tab();
    lose(send(page));
    const waiting = send(page);
    act(() => { page.result.current.dismiss(); });
    expect(tab().result.current.unanswered.map((c) => c.id)).toEqual([waiting.id]);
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

describe('the marks of one request', () => {
  it('each send has its own mark', () => {
    const page = tab();
    expect(send(page, 'same').id).not.toBe(send(page, 'same').id);
    expect(page.result.current.unanswered).toHaveLength(0); // both still out
  });

  it('a success answers every send of its request, another tab\'s too, and no other request', () => {
    const theirs = tab();
    lose(send(theirs, 'same'));
    lose(send(theirs, 'different'));
    const page = tab();
    const again = send(page, 'same');
    act(() => { again.settle('created'); });
    expect(tab().result.current.unanswered).toHaveLength(1);
  });

  it.each([[KEY_ANSWERS_MS - 1, 0], [KEY_ANSWERS_MS, 1]])(
    'a success %i ms after an unanswered send leaves %i warnings: past that the server has forgotten', (age, left) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 2, 4, 10, 0));
      const page = tab();
      lose(send(page, 'same'));
      vi.setSystemTime(Date.now() + age);
      const later = send(page, 'same');
      act(() => { later.settle('created'); });
      expect(page.result.current.unanswered).toHaveLength(left);
      vi.useRealTimers();
    });

  it.each([['refused', 1], ['unknown', 1]] as const)('a second send that is %s leaves %i warning', (outcome, left) => {
    const page = tab();
    lose(send(page, 'same'));
    const again = send(page, 'same');
    act(() => { again.settle(outcome); });
    expect(page.result.current.unanswered).toHaveLength(left);
  });

  it('a refused first send takes only its own mark: the second\'s stays', () => {
    const a = tab();
    const first = send(a, 'same');
    const second = send(tab(), 'same');
    act(() => { first.settle('refused'); });
    expect(localStorage.getItem(sentCreatePrefix(KEY) + second.id)).not.toBeNull();
  });

  it('several sends of one request are said once, from the first, and Dismiss forgets them all', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 4, 10, 0));
    const page = tab();
    lose(send(page, 'same'));
    vi.setSystemTime(Date.now() + 60_000);
    lose(send(page, 'same'));
    expect(page.result.current.unanswered.map((c) => c.sentAt)).toEqual([new Date(2026, 2, 4, 10, 0).getTime()]);
    act(() => { page.result.current.dismiss(); });
    expect(tab().result.current.unanswered).toHaveLength(0);
    vi.useRealTimers();
  });

  it('a mark from before keys is a warning that no later success removes', () => {
    localStorage.setItem(`${sentCreatePrefix(KEY)}old`, JSON.stringify({ data: true, savedAt: Date.now() }));
    const page = tab();
    const again = send(page, 'same');
    act(() => { again.settle('created'); });
    expect(page.result.current.unanswered.map((c) => c.id)).toEqual(['old']);
  });
});

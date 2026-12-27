/**
 * New invoice: every create carries an Idempotency-Key made of the form's own id and the body. The id is made when the
 * form starts and kept in its draft, so the same form sends the same key (a retry, a restored draft, a second tab) and
 * another form never does, whatever it holds. The server answers a repeat with the first result and says it is one; the
 * page then says which invoice that was instead of acting as if something new had been made.
 */
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/lib/apiFetch';
import { AuthContext } from '@/contexts/AuthContext';
import { CompanyContext } from '@/contexts/CompanyContext';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { advance, calls, description, pick, refused, routerEvents, serveInvoice, type } from '../helpers/invoiceAutosaveHarness';

const h = vi.hoisted(() => ({ router: null as null | Record<string, unknown>, push: null as null | ReturnType<typeof vi.fn> }));
vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('next/router', () => ({ useRouter: () => h.router }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
// A scan that reads nothing new: the form's content stays, only the way it was filled changes.
vi.mock('@/components/accounting/ScanAndFillButton', () => ({
  ScanAndFillButton: ({ onExtracted }: { onExtracted: (data: unknown) => void }) => (
    <button type="button" onClick={() => onExtracted({ customerName: null, date: null, dueDate: null, vatRate: null, lineItems: [], confidence: 1 })}>Scan</button>
  ),
}));

import NewPage from '../../../pages/accounting/customer-invoices/new';
import { useLocalInvoiceDraft, type LocalDraftData } from '@/components/accounting/customer-invoices/useLocalInvoiceDraft';

const KEY = 'isaflow:invoice-draft:co-1:u-1';
const NOTICE = /may already exist/i;
const SAVED = /nothing new was created/i;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
useApiJsonOverMock();
beforeEach(() => {
  vi.useFakeTimers();
  const events = routerEvents();
  h.push = vi.fn(async (url: string) => { events.emit('routeChangeStart', url); return true; });
  h.router = { query: {}, pathname: '/x', asPath: '/x', isReady: true, events, push: h.push, replace: h.push, beforePopState: () => undefined };
  localStorage.clear();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.mocked(apiFetch).mockReset(); localStorage.clear(); });

const settle = async () => { for (let i = 0; i < 6; i++) await advance(0); };

/** The create route as the browser sees it: one invoice per key, and a repeat answers the first, marked as one. */
const kept = new Map<string, { id: string; invoiceNumber: string }>();
let made = 0;
type Turn = 'answered' | 'lost' | 'refused' | 'cut off';
const create1 = (key: string) => {
  const first = kept.get(key);
  if (first) return { data: first, replayed: true };
  const data = { id: `inv-${++made}`, invoiceNumber: `INV-${made}` };
  kept.set(key, data);
  return { data, replayed: false };
};
/** The creates take these turns in order; one past the list is answered. */
function server(...turns: Turn[]) {
  serveInvoice((u) => {
    if (!u.includes('customer-invoices-create')) return undefined;
    const turn = turns.shift() ?? 'answered';
    if (turn === 'refused') return Promise.resolve(refused(400, 'Not now'));
    // An error status with a body that stops part way (a connection dropped mid-answer): nothing in it can be relied on.
    if (turn === 'cut off') return Promise.resolve(new Response('{"success":true,"data":{"id":"inv', { status: 500 }));
    const { data, replayed } = create1(sent().at(-1)!.key);
    if (turn === 'lost') return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve(new Response(JSON.stringify({ success: true, data }), {
      status: 201, headers: { 'content-type': 'application/json', ...(replayed && { 'Idempotent-Replayed': 'true' }) },
    }));
  });
}
beforeEach(() => { kept.clear(); made = 0; });
const sent = () => calls('customer-invoices-create').map(([, init]) => ({
  key: (init!.headers as Record<string, string>)['Idempotency-Key'], body: String(init!.body),
}));
async function open() {
  render(
    <AuthContext.Provider value={{ user: { id: 'u-1' } } as never}>
      <CompanyContext.Provider value={{ activeCompany: { id: 'co-1' } } as never}><NewPage /></CompanyContext.Provider>
    </AuthContext.Provider>,
  );
  await advance(0);
}
async function fill(work = 'Work') {
  await pick('Client', /Client/);
  type(description(), work);
  type(screen.getAllByLabelText(/^Unit price/)[0]!, '100');
}
/** A real reload runs no unmount effects: what the device holds is what it held as the page went. */
async function reload() {
  const held = Object.entries({ ...localStorage }) as [string, string][];
  cleanup();
  localStorage.clear();
  for (const [k, v] of held) localStorage.setItem(k, v);
  await open();
}
const press = async (name: RegExp | string) => { fireEvent.click(screen.getByRole('button', { name })); await settle(); };
const create = () => press(/^create invoice$/i);
const saveAndNew = () => press(/save & new/i);
const restore = () => press('Restore');
const actionBar = () => screen.getByRole('group', { name: 'Invoice actions' });
/** The sent marks, as another tab that read before this one wrote would not have seen them. */
const forgetMarks = () => Object.keys(localStorage).filter((k) => k.includes(':sent:')).forEach((k) => localStorage.removeItem(k));

describe('which form it is', () => {
  it('a create carries a key, and the next invoice another, even with the same content', async () => {
    server();
    await open();
    await fill();
    await saveAndNew();
    await fill();
    await saveAndNew();
    const [first, second] = sent();
    expect(first!.key).toMatch(UUID);
    expect(second!.body).toBe(first!.body);
    expect(second!.key).not.toBe(first!.key);
    expect(made).toBe(2);
  });

  it.each([['Create', create], ['Save & New', saveAndNew]])(
    'answer lost, draft discarded, the same invoice typed again on purpose (%s): it is created', async (_name, go) => {
      server('lost');
      await open();
      await fill();
      await advance(1_000);
      await create();
      await reload();
      await press('Discard');
      await fill();
      await go();
      expect(made).toBe(2);
      expect(screen.queryByText(SAVED)).toBeNull();
    });

  it('two tabs send the same restored draft, neither having seen the other\'s mark: one invoice', async () => {
    server('lost');
    await open();
    await fill();
    await advance(1_000);
    await reload(); // the draft both tabs restore
    await restore();
    await create();
    forgetMarks();
    await reload();
    await restore();
    await create();
    const [first, second] = sent();
    expect(second).toEqual(first);
    expect(made).toBe(1);
  });

  it('refused in one tab while the other\'s retry is out, then that one\'s answer is lost: reload and save makes no second', async () => {
    let refuse!: () => void;
    server();
    const served = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation((url, init) => (String(url).includes('customer-invoices-create') && !refuse
      ? new Promise<Response>((resolve) => { refuse = () => resolve(refused(503, 'Try again')); })
      : served(url, init)));
    await open();
    await fill();
    await advance(1_000);
    await create(); // tab A, waiting
    // Tab B: opens blank and restores the same draft, so it makes its own key from that form and the same body.
    const theirs = renderHook(() => {
      const [snapshot, onRestore] = useState({ form: { clientId: '' }, lines: [], taxMode: 'exclusive' } as unknown as LocalDraftData);
      return useLocalInvoiceDraft({ mode: 'local', companyId: 'co-1', userId: 'u-1', snapshot, onRestore });
    }).result;
    act(() => { theirs.current.restore(); });
    let retry!: ReturnType<typeof theirs.current.sending>;
    act(() => { retry = theirs.current.sending(sent()[0]!.body, 'Client'); }); // sends the same request,
    expect(retry.key).toBe(sent()[0]!.key);
    create1(retry.key); // which the server saves,
    act(() => { refuse(); });
    await settle();
    act(() => { retry.settle('unknown'); }); // and whose answer is lost
    await reload();
    expect(screen.getByText(NOTICE)).toBeTruthy();
    await restore();
    await create();
    expect(sent().at(-1)).toEqual(sent()[0]);
    expect(made).toBe(1);
  });

  it('after a reload, the restored draft sends the same key and body', async () => {
    server('lost');
    await open();
    await fill();
    await advance(1_000);
    await create();
    await reload();
    await restore();
    await create();
    const [first, second] = sent();
    expect(second).toEqual(first);
    expect(made).toBe(1);
  });

  it('the form sent is the one a reload brings back, even when another tab\'s form took its place', async () => {
    server('lost');
    await open();
    await fill();
    await advance(1_000);
    const stored = JSON.parse(localStorage.getItem(KEY)!) as { data: { form: { notes: string }; formId: string } };
    stored.data.form.notes = 'another tab';
    stored.data.formId = crypto.randomUUID();
    localStorage.setItem(KEY, JSON.stringify(stored));
    await create();
    await reload();
    await restore();
    await create();
    const [first, second] = sent();
    expect(second).toEqual(first);
  });

  it.each([
    ['kept before forms had ids', (data: Record<string, unknown>) => { delete data.formId; }],
    ['whose stored id is not an id', (data: Record<string, unknown>) => { data.formId = 'not an id'; }],
  ])('a draft %s is restored and sends a key', async (_which, spoil) => {
    server();
    await open();
    await fill();
    await advance(1_000);
    const stored = JSON.parse(localStorage.getItem(KEY)!) as { data: Record<string, unknown> };
    spoil(stored.data);
    localStorage.setItem(KEY, JSON.stringify(stored));
    await reload();
    await restore();
    await create();
    expect(sent()[0]!.key).toMatch(UUID);
    expect(made).toBe(1);
  });

  it('a new id alone is not an edit: a scan that changes nothing keeps no draft', async () => {
    server();
    await open();
    await press('Scan');
    await advance(1_000);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('a page left open past midnight: the blank form after Save & New is not kept as a draft', async () => {
    server();
    await open();
    await fill();
    act(() => { vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000); }); // the next blank form carries another date
    await saveAndNew();
    await advance(1_000);
    expect(made).toBe(1);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('a line removed and typed again is the same content', async () => {
    server('lost');
    await open();
    await fill();
    await create();
    act(() => { vi.setSystemTime(Date.now() + 5_000); });
    await press(/add line/i);
    fireEvent.click(screen.getAllByRole('button', { name: /remove line/i })[0]!);
    await settle();
    type(description(), 'Work');
    type(screen.getAllByLabelText(/^Unit price/)[0]!, '100');
    await create();
    const [first, second] = sent();
    expect(second).toEqual(first);
  });

  it('a typo fixed after a lost answer: the warning is there before the save, names the invoice, and stays after it', async () => {
    server('lost');
    await open();
    await fill();
    await create();
    type(description(), 'Work, corrected');
    const warning = () => within(actionBar()).getByRole('alert').textContent!.replace(/\s+/g, ' ');
    expect(warning()).toMatch(NOTICE);
    expect(warning()).toMatch(/Client, R ?1(00|15)\.00/);
    await create();
    const [first, second] = sent();
    expect(second!.key).not.toBe(first!.key);
    expect(made).toBe(2);
    expect(warning()).toMatch(/Client, R ?1(00|15)\.00/);
    await reload();
    expect(screen.getByText(NOTICE)).toBeTruthy();
  });

  it.each([
    ['a draft on offer but not restored', async () => { await reload(); await fill(); }],
    ['a scan over the form', async () => { await press('Scan'); }],
  ])('%s lends no id: the same content is another request', async (_how, again) => {
    server('lost');
    await open();
    await fill();
    await advance(1_000);
    await create();
    await again();
    expect(screen.getByText(NOTICE)).toBeTruthy();
    await create();
    const [first, second] = sent();
    expect(second!.body).toBe(first!.body);
    expect(second!.key).not.toBe(first!.key);
  });

  it('the page opened again after a create is a new form', async () => {
    server();
    await open();
    await fill();
    await create();
    act(() => { (h.router as { events: { emit: (e: string, url: string) => void } }).events.emit('routeChangeComplete', '/accounting/customer-invoices/new'); });
    await settle();
    await fill();
    await create();
    const [first, second] = sent();
    expect(second!.body).toBe(first!.body);
    expect(second!.key).not.toBe(first!.key);
    expect(made).toBe(2);
  });

  it('an error answer that arrives cut off: a warning, no word of an invoice, and the same key again', async () => {
    server('cut off');
    await open();
    await fill();
    await create();
    expect(within(actionBar()).getByRole('alert').textContent).toMatch(NOTICE);
    expect(screen.queryByText(SAVED)).toBeNull();
    expect(h.push).not.toHaveBeenCalled();
    await create();
    const [first, second] = sent();
    expect(second).toEqual(first);
    expect(h.push).toHaveBeenCalledWith('/accounting/customer-invoices/inv-1');
  });

  it('a refused retry says nothing about the first request: the warning stays, and so does the key', async () => {
    server('lost', 'refused');
    await open();
    await fill();
    await create();
    await create();
    expect(screen.getByText('Not now')).toBeTruthy();
    expect(screen.getByText(NOTICE)).toBeTruthy();
    await create();
    const [first, , third] = sent();
    expect(third!.key).toBe(first!.key);
    expect(made).toBe(1);
  });

  it('Dismiss removes the warning only: the same form still sends its key', async () => {
    server('lost');
    await open();
    await fill();
    await create();
    await press('Dismiss');
    await create();
    const [first, second] = sent();
    expect(second).toEqual(first);
    expect(made).toBe(1);
  });

  it('two lost sends of one form are one invoice in the warning', async () => {
    server('lost', 'lost');
    await open();
    await fill();
    await create();
    await create();
    expect(within(actionBar()).getByRole('alert').textContent).not.toMatch(/invoices/);
  });
});

describe('the answer is an earlier send\'s', () => {
  it.each([['Create', create], ['Save & New', saveAndNew]])(
    '%s says which invoice it already is, and keeps the form on screen', async (_name, go) => {
      server('lost');
      await open();
      await fill();
      await advance(1_000);
      await create();
      await go();
      const told = within(actionBar()).getByRole('alert');
      expect(told.textContent).toMatch(SAVED);
      expect(told.textContent).toContain('INV-1');
      // The invoice may have been cancelled or changed since: the words must not promise it stands.
      expect(told.textContent).toMatch(/cancelled/i);
      expect(told.textContent).not.toMatch(/exists/i);
      expect(within(told).getByRole('link', { name: /open/i }).getAttribute('href')).toBe('/accounting/customer-invoices/inv-1');
      expect(h.push).not.toHaveBeenCalled();
      expect(description().value).toBe('Work');
      expect(screen.queryByText(NOTICE)).toBeNull();
      expect(made).toBe(1);
      await reload();
      expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull(); // saved: not offered again
      expect(screen.queryByText(NOTICE)).toBeNull();
    });

  it('Approve & email approves and emails nothing', async () => {
    server('lost');
    await open();
    await fill();
    await create();
    await press(/approve/i);
    expect(within(actionBar()).getByRole('alert').textContent).toMatch(SAVED);
    expect(calls('customer-invoices-detail').filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    expect(calls('invoice-email')).toHaveLength(0);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.push).not.toHaveBeenCalled();
  });

  it('the new-invoice page opened again after it says nothing about the earlier invoice', async () => {
    server('lost');
    await open();
    await fill();
    await create();
    await create();
    expect(screen.getByText(SAVED)).toBeTruthy();
    act(() => { (h.router as { events: { emit: (e: string, url: string) => void } }).events.emit('routeChangeComplete', '/accounting/customer-invoices/new'); });
    await settle();
    expect(screen.queryByText(SAVED)).toBeNull();
    expect((screen.getByRole('button', { name: /^create invoice$/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('the details can be used for a new invoice, deliberately', async () => {
    server('lost');
    await open();
    await fill();
    await create();
    await create();
    await press(/new invoice/i);
    expect(screen.queryByText(SAVED)).toBeNull();
    expect(description().value).toBe('Work');
    await create();
    expect(made).toBe(2);
    expect(h.push).toHaveBeenCalledWith('/accounting/customer-invoices/inv-2');
  });

  it('the new invoice from those details is kept like any other: its answer lost, a reload restores it and it is made once', async () => {
    server('lost', 'answered', 'lost');
    await open();
    await fill();
    await create();
    await create();
    await press(/new invoice/i);
    await advance(1_000);
    await create(); // the new invoice: made, its answer lost
    await reload();
    await restore();
    await create();
    const [, , third, fourth] = sent();
    expect(fourth).toEqual(third);
    expect(made).toBe(2);
  });

  it('after it, nothing on the page creates until the user asks for a new invoice', async () => {
    server('lost');
    await open();
    await fill();
    await create();
    await create();
    for (const name of [/^create invoice$/i, /save & new/i, /approve/i]) {
      expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
      await press(name);
    }
    expect(description().closest('fieldset')!.disabled).toBe(true);
    expect(sent()).toHaveLength(2);
    expect(screen.getByText(SAVED)).toBeTruthy();
    expect(made).toBe(1);
  });

  it('after 24 h the server has forgotten: the warning is there before the save, and stays after it', async () => {
    server('lost');
    await open();
    await fill();
    await advance(1_000);
    await create();
    act(() => { vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000); });
    kept.clear();
    await reload();
    expect(screen.getByText(NOTICE)).toBeTruthy();
    await restore();
    await create();
    expect(made).toBe(2);
    await reload();
    expect(screen.getByText(NOTICE)).toBeTruthy();
  });
});

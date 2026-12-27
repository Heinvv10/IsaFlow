/**
 * New invoice, leaving while the create is out: the server may create the invoice whatever the page does, so leaving
 * asks, the draft is kept before the request goes, and a create that got no answer is said so by the Create button and
 * on the next visit. Each create has its own mark: only its own answer or Dismiss removes it.
 */
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/lib/apiFetch';
import { AuthContext } from '@/contexts/AuthContext';
import { CompanyContext } from '@/contexts/CompanyContext';
import { clearInvoiceDrafts } from '@/lib/invoiceDrafts';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { advance, calls, description, json, pick, refused, routerEvents, serveInvoice, type } from '../helpers/invoiceAutosaveHarness';

const h = vi.hoisted(() => ({ router: null as null | Record<string, unknown>, push: null as null | ReturnType<typeof vi.fn> }));
vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock('next/router', () => ({ useRouter: () => h.router }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/accounting/ScanAndFillButton', () => ({ ScanAndFillButton: () => null }));

import NewPage from '../../../pages/accounting/customer-invoices/new';
import { useLocalInvoiceDraft, type LocalDraftData } from '@/components/accounting/customer-invoices/useLocalInvoiceDraft';

const KEY = 'isaflow:invoice-draft:co-1:u-1';
const NOTICE = /may already exist/i;
useApiJsonOverMock();
let confirm: ReturnType<typeof vi.fn>;
const original = window.confirm;
beforeEach(() => {
  vi.useFakeTimers();
  const events = routerEvents();
  h.push = vi.fn(async (url: string) => { events.emit('routeChangeStart', url); return true; });
  h.router = { query: {}, pathname: '/x', asPath: '/x', isReady: true, events, push: h.push, replace: h.push, beforePopState: () => undefined };
  confirm = vi.fn(() => false);
  window.confirm = confirm as unknown as typeof window.confirm;
  localStorage.clear();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); window.confirm = original; vi.mocked(apiFetch).mockReset(); localStorage.clear(); });

const settle = async () => { for (let i = 0; i < 6; i++) await advance(0); };
const createButton = () => screen.getByRole('button', { name: /^create invoice$/i });
const unloadAsks = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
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
type Answer = () => Promise<Response> | undefined;
const held: Answer = () => new Promise<Response>(() => undefined);
const dropped: Answer = () => Promise.reject(new TypeError('Failed to fetch'));
/** The creates are answered in turn; one past the list succeeds. */
function answerCreates(...answers: Answer[]) {
  serveInvoice((u) => (u.includes('customer-invoices-create') ? answers.shift()?.() : undefined));
}
const actionBar = () => screen.getByRole('group', { name: 'Invoice actions' });
const BLANK: LocalDraftData = { form: { clientId: '' } as never, lines: [], taxMode: 'exclusive' };
/** The draft of another open tab on the same company and user. */
const otherTab = () => renderHook(() => useLocalInvoiceDraft({ mode: 'local', companyId: 'co-1', userId: 'u-1', snapshot: BLANK, onRestore: () => undefined })).result;
/** What the browser fires in every other tab after a write. */
const storageChanged = () => act(() => { window.dispatchEvent(new StorageEvent('storage')); });
const create = async () => { fireEvent.click(createButton()); await settle(); };

describe('the create is out', () => {
  it.each([['after the draft was kept', 1_000], ['before the 800 ms are up', 0]])(
    'reload %s: it asks, and the next visit has the form to restore and says it may already exist', async (_when, wait) => {
      answerCreates(held);
      await open();
      await fill();
      await advance(wait);
      await create();
      expect(unloadAsks()).toBe(true);
      await reload();
      expect(screen.getByText(NOTICE)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Restore' })).toBeTruthy();
    });

  it('a link asks and says the save is still finishing', async () => {
    answerCreates(held);
    await open();
    await fill();
    await advance(1_000);
    await create();
    await (h.router as { push: (u: string) => Promise<boolean> }).push('/elsewhere');
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/save is still finishing/i));
  });

  it('a sign-out in this tab does not ask', async () => {
    answerCreates(held);
    await open();
    await fill();
    await create();
    act(() => { clearInvoiceDrafts(); });
    expect(unloadAsks()).toBe(false);
  });

  it('asks without a company to keep a draft under', async () => {
    answerCreates(held);
    render(<NewPage />);
    await advance(0);
    await fill();
    await create();
    expect(unloadAsks()).toBe(true);
  });

  it('a double click sends one create', async () => {
    answerCreates(held);
    await open();
    await fill();
    const button = createButton();
    fireEvent.click(button);
    fireEvent.click(button);
    await settle();
    expect(calls('customer-invoices-create')).toHaveLength(1);
  });
});

describe('the answer', () => {
  it('created: goes to the invoice without a question, and the next visit says nothing', async () => {
    serveInvoice();
    await open();
    await fill();
    await create();
    expect(h.push).toHaveBeenCalledWith('/accounting/customer-invoices/inv-1');
    expect(confirm).not.toHaveBeenCalled();
    expect(unloadAsks()).toBe(false);
    await reload();
    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  });

  it.each([[400], [503]])('refused by the app (%i): the input and the guard stay, and nothing says it may exist', async (status) => {
    serveInvoice((u) => (u.includes('customer-invoices-create') ? refused(status, 'Not now') : undefined));
    await open();
    await fill();
    await create();
    expect(screen.getByText('Not now')).toBeTruthy();
    expect(description().value).toBe('Work');
    expect(screen.queryByText(NOTICE)).toBeNull();
    await advance(1_000);
    type(description(), 'Work, changed');
    expect(unloadAsks()).toBe(true); // a real unsaved change still asks
    await reload();
    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it.each<[string, Answer]>([
    ['a gateway page', () => Promise.resolve(new Response('<html>Bad gateway</html>', { status: 502 }))],
    ['a dropped connection', dropped],
    ['a 2xx with no invoice', () => Promise.resolve(json(201, { success: true, data: {} }))],
    ['a failed COMMIT', () => Promise.resolve(json(500, { success: false, data: null, message: 'An unexpected error occurred', code: 'COMMIT_FAILED' }))],
  ])('%s: an alert by the Create button and on the next visit says it may exist, until dismissed', async (_name, answer) => {
    answerCreates(answer);
    await open();
    await fill();
    await create();
    expect(within(actionBar()).getByRole('alert').textContent).toMatch(NOTICE);
    expect(screen.queryByText(/try again|unexpected error/i)).toBeNull();
    await reload();
    expect(within(actionBar()).getByRole('alert').textContent).toMatch(NOTICE);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(document.activeElement).toBe(actionBar());
    await reload();
    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(localStorage.getItem(KEY)).not.toBeNull(); // the form itself is still offered
  });
});

describe('each create has its own mark', () => {
  it('a plain-http origin (no crypto.randomUUID) still creates', async () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    answerCreates();
    await open();
    await fill();
    await create();
    expect(calls('customer-invoices-create')).toHaveLength(1);
    expect(h.push).toHaveBeenCalledWith('/accounting/customer-invoices/inv-1');
  });

  it('a later create that succeeds (Save & New, the kept draft unanswered) leaves the earlier warning', async () => {
    answerCreates(held);
    await open();
    await fill();
    await create();
    await reload();
    await fill('Another invoice');
    fireEvent.click(screen.getByRole('button', { name: /save & new/i }));
    await settle();
    expect(calls('customer-invoices-create')).toHaveLength(2);
    expect(screen.getByText(NOTICE)).toBeTruthy();
    await reload();
    expect(screen.getByText(NOTICE)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restore' })).toBeTruthy();
  });

  it('a retry the app refuses says nothing about the request that got no answer', async () => {
    answerCreates(dropped, () => Promise.resolve(refused(400, 'Not now')));
    await open();
    await fill();
    await create();
    await create();
    expect(screen.getByText('Not now')).toBeTruthy();
    await reload();
    expect(screen.getByText(NOTICE)).toBeTruthy();
  });

  it('another tab\'s answered create leaves this one\'s warning', async () => {
    serveInvoice();
    const first = otherTab();
    act(() => { first.current.sending('theirs'); }); // never answered: that tab is reloaded
    await open();
    await fill();
    await create();
    await reload();
    expect(screen.getByText(NOTICE)).toBeTruthy();
  });

  it('an open tab hears of another tab\'s create, with the time sent, until that tab has its answer', async () => {
    vi.setSystemTime(new Date(2026, 2, 4, 10, 5));
    serveInvoice();
    await open();
    const other = otherTab();
    let sent!: ReturnType<typeof other.current.sending>;
    act(() => { sent = other.current.sending('theirs'); });
    storageChanged();
    expect(screen.getByRole('alert').textContent).toContain('04 Mar 2026, 10:05');
    expect(other.current.unanswered).toHaveLength(0); // its own create, still out
    act(() => { sent.settle('created'); });
    storageChanged();
    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it('clearing the draft keeps the warning', async () => {
    const tab = otherTab();
    act(() => { tab.current.sending('theirs').settle('unknown'); });
    act(() => { tab.current.clear(); });
    expect(tab.current.unanswered).toHaveLength(1);
  });

  it('dismissed in another tab while still out, then lost: this page still says it', async () => {
    let lose!: () => void;
    answerCreates(() => new Promise<Response>((_, reject) => { lose = () => reject(new TypeError('Failed to fetch')); }));
    await open();
    await fill();
    await create();
    const other = otherTab();
    act(() => { other.current.dismissUnanswered(); });
    lose();
    await settle();
    expect(within(actionBar()).getByRole('alert').textContent).toMatch(NOTICE);
    expect(within(actionBar()).getByRole('alert').textContent).not.toMatch(/invoices/); // one create, said once
  });

  it('a full storage still says it on this page', async () => {
    const write = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    answerCreates(dropped);
    await open();
    await fill();
    await create();
    expect(write).toHaveBeenCalled();
    expect(localStorage.length).toBe(0); // nothing could be written
    expect(screen.getByText(NOTICE)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(NOTICE)).toBeNull();
  });
});

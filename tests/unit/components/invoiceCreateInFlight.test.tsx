/**
 * New invoice, leaving while the create is out: the server may create the invoice whatever the page does, so leaving
 * asks, the draft is kept before the request goes, and a create that got no answer is said so on the next visit.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/lib/apiFetch';
import { AuthContext } from '@/contexts/AuthContext';
import { CompanyContext } from '@/contexts/CompanyContext';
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
afterEach(() => { cleanup(); vi.useRealTimers(); window.confirm = original; vi.mocked(apiFetch).mockReset(); localStorage.clear(); });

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
async function fill() {
  await pick('Client', /Client/);
  type(description(), 'Work');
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
/** The create stays unanswered until the returned function is called. */
function holdCreate() {
  let answer: (r: Response) => void = () => undefined;
  serveInvoice((u) => (u.includes('customer-invoices-create') ? new Promise<Response>((r) => { answer = r; }) : undefined));
  return (r: Response) => answer(r);
}
const create = async () => { fireEvent.click(createButton()); await settle(); };

describe('the create is out', () => {
  it.each([['after the draft was kept', 1_000], ['before the 800 ms are up', 0]])(
    'reload %s: it asks, and the next visit has the form to restore and says it may already exist', async (_when, wait) => {
      holdCreate();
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
    holdCreate();
    await open();
    await fill();
    await advance(1_000);
    await create();
    await (h.router as { push: (u: string) => Promise<boolean> }).push('/elsewhere');
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/save is still finishing/i));
  });

  it('a double click sends one create', async () => {
    holdCreate();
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

  it.each([
    ['a gateway page', () => Promise.resolve(new Response('<html>Bad gateway</html>', { status: 502 }))],
    ['a dropped connection', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 2xx with no invoice', () => Promise.resolve(json(201, { success: true, data: {} }))],
  ])('%s: says at once and on the next visit that it may exist, until dismissed', async (_name, answer) => {
    serveInvoice((u) => (u.includes('customer-invoices-create') ? answer() : undefined));
    await open();
    await fill();
    await create();
    expect(screen.getByText(NOTICE)).toBeTruthy();
    await reload();
    expect(screen.getByText(NOTICE)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(NOTICE)).toBeNull();
    await reload();
    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(localStorage.getItem(KEY)).not.toBeNull(); // the form itself is still offered
  });
});

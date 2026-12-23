/**
 * New invoice: every create carries an Idempotency-Key. A retry after an unanswered create sends the same key while the
 * content is the same, also after a reload, so the server answers the first result instead of creating again.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/lib/apiFetch';
import { AuthContext } from '@/contexts/AuthContext';
import { CompanyContext } from '@/contexts/CompanyContext';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { advance, calls, description, pick, refused, routerEvents, serveInvoice, type } from '../helpers/invoiceAutosaveHarness';

const h = vi.hoisted(() => ({ router: null as null | Record<string, unknown> }));
vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock('next/router', () => ({ useRouter: () => h.router }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/accounting/ScanAndFillButton', () => ({ ScanAndFillButton: () => null }));

import NewPage from '../../../pages/accounting/customer-invoices/new';

const NOTICE = /may already exist/i;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
useApiJsonOverMock();
beforeEach(() => {
  vi.useFakeTimers();
  const events = routerEvents();
  const push = async () => true;
  h.router = { query: {}, pathname: '/x', asPath: '/x', isReady: true, events, push, replace: push, beforePopState: () => undefined };
  localStorage.clear();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.mocked(apiFetch).mockReset(); localStorage.clear(); });

const settle = async () => { for (let i = 0; i < 6; i++) await advance(0); };
type Answer = () => Promise<Response> | undefined;
const dropped: Answer = () => Promise.reject(new TypeError('Failed to fetch'));
const no: Answer = () => Promise.resolve(refused(400, 'Not now'));
/** The creates are answered in turn; one past the list succeeds. */
function answerCreates(...answers: Answer[]) {
  serveInvoice((u) => (u.includes('customer-invoices-create') ? answers.shift()?.() : undefined));
}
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
const press = async (name: RegExp) => { fireEvent.click(screen.getByRole('button', { name })); await settle(); };
const create = () => press(/^create invoice$/i);

describe('the key', () => {
  it('a create carries one, and the next invoice a new one', async () => {
    answerCreates();
    await open();
    await fill();
    await press(/save & new/i);
    await fill();
    await press(/save & new/i);
    const [first, second] = sent();
    expect(first!.key).toMatch(UUID);
    expect(second!.body).toBe(first!.body);
    expect(second!.key).not.toBe(first!.key);
  });

  it('a retry after a lost answer sends the same key and body until it is answered', async () => {
    answerCreates(dropped, dropped);
    await open();
    await fill();
    await create();
    await create();
    await create();
    const [first, second, third] = sent();
    expect([second, third]).toEqual([first, first]);
    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it('after a reload, the restored draft sends the same key and body', async () => {
    answerCreates(dropped);
    await open();
    await fill();
    await advance(1_000);
    await create();
    await reload();
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await settle();
    await create();
    const [first, second] = sent();
    expect(second).toEqual(first);
    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it('a line removed and typed again is the same content', async () => {
    answerCreates(dropped);
    await open();
    await fill();
    await create();
    act(() => { vi.setSystemTime(Date.now() + 5_000); });
    fireEvent.click(screen.getByRole('button', { name: /add line/i }));
    fireEvent.click(screen.getAllByRole('button', { name: /remove line/i })[0]!);
    await settle();
    type(description(), 'Work');
    type(screen.getAllByLabelText(/^Unit price/)[0]!, '100');
    await create();
    const [first, second] = sent();
    expect(second).toEqual(first);
  });

  it('a changed form gets a new key, and the warning about the first stays', async () => {
    answerCreates(dropped);
    await open();
    await fill();
    await create();
    type(description(), 'Other work');
    await create();
    const [first, second] = sent();
    expect(second!.key).not.toBe(first!.key);
    expect(screen.getByText(NOTICE)).toBeTruthy();
  });

  it('a refused create frees its key: the next send has a new one', async () => {
    answerCreates(no);
    await open();
    await fill();
    await create();
    await create();
    const [first, second] = sent();
    expect(second!.key).not.toBe(first!.key);
  });

  it('a refused retry says nothing about the first request: warning and key stay', async () => {
    answerCreates(dropped, no);
    await open();
    await fill();
    await create();
    await create();
    expect(screen.getByText('Not now')).toBeTruthy();
    expect(screen.getByText(NOTICE)).toBeTruthy();
    await create();
    const [first, , third] = sent();
    expect(third!.key).toBe(first!.key);
  });

  it('Dismiss ends it: the next send has a new key', async () => {
    answerCreates(dropped);
    await open();
    await fill();
    await create();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await create();
    const [first, second] = sent();
    expect(second!.key).not.toBe(first!.key);
  });
});

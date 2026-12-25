// The new goods received note form sends one Idempotency-Key for as long as it is open, so whatever is sent from it books at most
// once: a double click, a resend after a lost answer, a correction after a refusal. A newly opened form has a new key.
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const { push, reload } = vi.hoisted(() => ({ push: vi.fn(), reload: vi.fn() }));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('next/router', () => ({ useRouter: () => ({ push, reload, query: {}, pathname: '/' }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/lib/logger', () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();

import { apiFetch } from '@/lib/apiFetch';
import { KEY_ANSWERS_MS } from '@/lib/idempotency/keyLifetime';
import NewGoodsReceivedPage from '../../../pages/accounting/goods-received/new';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LIST = '/accounting/goods-received';
const ok = (data: unknown, status = 200, headers?: Record<string, string>) => new Response(JSON.stringify({ success: true, data }), { status, headers });
const refusal = (status: number, message: string) => new Response(JSON.stringify({ success: false, error: { code: 'X', message } }), { status });

/** A server that keeps the rule of the route: one booking per key, the first answer again for the same body, 422 for another. Without a
 *  key it books every request, as the route did before it required one. */
let received: number; // of the order's 10, as the order shows it
let bookings: Array<{ key: string; body: string }>;
let sent: Array<{ key: string; body: string }>;
let before: (attempt: number) => Response | null;
let after: (attempt: number) => Response | null;
async function server(init: RequestInit): Promise<Response> {
  const key = new Headers(init.headers).get('Idempotency-Key') ?? '';
  const body = String(init.body);
  sent.push({ key, body });
  const attempt = sent.length;
  const refused = before(attempt);
  if (refused) return refused;
  const first = key ? bookings.find((b) => b.key === key) : undefined;
  if (first && first.body !== body) return refusal(422, 'Idempotency key reused with a different request');
  if (!first) bookings.push({ key, body });
  const lost = after(attempt);
  if (lost) return lost;
  return ok({ id: 'g1', grn_number: 'GRN-00012' }, 201, first ? { 'Idempotent-Replayed': 'true' } : undefined);
}

beforeEach(() => {
  bookings = []; sent = []; received = 0;
  reload.mockReset();
  before = () => null; after = () => null;
  push.mockReset().mockResolvedValue(true);
  vi.mocked(apiFetch).mockReset().mockImplementation(async (url: unknown, init?: unknown) => {
    const u = String(url);
    if (u.includes('/purchase-orders?status=approved')) return ok([{ id: 'po1', po_number: 'PO-1', supplier_name: 'Acme' }]);
    if (u.includes('/purchase-orders?status=')) return ok([]);
    if (u.includes('/purchase-orders/po1')) return ok({ items: [{ id: 'pi1', description: 'Bolts', quantity: 10, quantity_received: received }] });
    return server(init as RequestInit);
  });
});

afterEach(() => { vi.restoreAllMocks(); });

async function openForm() {
  render(<NewGoodsReceivedPage />);
  await waitFor(() => expect(screen.getByRole('option', { name: /PO-1/ })).toBeTruthy());
  fireEvent.change(screen.getByLabelText(/Purchase order/), { target: { value: 'po1' } });
  await waitFor(() => expect(screen.getByText('Bolts')).toBeTruthy());
}
async function pickAgain() {
  fireEvent.change(screen.getByLabelText(/Purchase order/), { target: { value: '' } });
  await waitFor(() => expect(screen.queryByText('Bolts')).toBeNull());
  fireEvent.change(screen.getByLabelText(/Purchase order/), { target: { value: 'po1' } });
  await waitFor(() => expect(screen.getByText('Bolts')).toBeTruthy());
}
const button = () => screen.getByRole('button', { name: /Create GRN|Saving/ }) as HTMLButtonElement;
const quantity = (value: string) => fireEvent.change(screen.getByRole('spinbutton'), { target: { value } });
async function submit() {
  const n = sent.length;
  fireEvent.click(button());
  await waitFor(() => expect(sent).toHaveLength(n + 1));
  await waitFor(() => expect(button().disabled).toBe(false));
}
const UNCONFIRMED = /not confirmed whether.*saved.*Create GRN again here.*not be booked twice.*leave or reload this page, check the goods received list first/i;
const ALREADY_SAVED = /already saved as GRN-00012.*nothing was added now/i;
const lostAnswer = (): never => { throw new TypeError('Failed to fetch'); };

describe('the key of the new goods received note form', () => {
  it('a double click books once', async () => {
    await openForm();
    fireEvent.click(button());
    fireEvent.click(button());
    await waitFor(() => expect(push).toHaveBeenCalledWith(LIST));
    await waitFor(() => expect(button().disabled).toBe(false));
    expect(new Set(sent.map((s) => s.key)).size).toBe(1);
    expect(sent[0]!.key).toMatch(UUID);
    expect(bookings).toHaveLength(1);
  });

  it('a resend after a lost answer books once, and the repeated answer says the receipt was already saved', async () => {
    after = (n) => (n === 1 ? lostAnswer() : null);
    await openForm();
    await submit();
    expect(screen.getByText(UNCONFIRMED)).toBeTruthy();
    expect(screen.queryByText(/could not create/i)).toBeNull(); // it may well have been
    expect(push).not.toHaveBeenCalled();
    await submit();
    expect(screen.getByRole('status').textContent).toMatch(ALREADY_SAVED);
    expect(push).not.toHaveBeenCalled();
    expect(screen.queryByText(UNCONFIRMED)).toBeNull();
    expect(sent[1]!.key).toBe(sent[0]!.key);
    expect(bookings).toHaveLength(1);
  });

  it('an error page from in front of the app is no answer either: not confirmed, not "could not create"', async () => {
    after = (n) => (n === 1 ? new Response('<html>504 Gateway Time-out</html>', { status: 504 }) : null);
    await openForm();
    await submit();
    expect(screen.getByText(UNCONFIRMED)).toBeTruthy();
    await submit();
    expect(screen.getByRole('status').textContent).toMatch(ALREADY_SAVED);
    expect(bookings).toHaveLength(1);
  });

  it('the rest of the order entered in a form whose answer was lost is not taken for saved: it says so, with the list and a new note', async () => {
    after = (n) => (n === 1 ? lostAnswer() : null);
    await openForm();
    quantity('5');
    await submit();
    received = 5; // the first 5 were booked: picking the order again offers the other 5, the same body as before
    await pickAgain();
    await waitFor(() => expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('5'));
    await submit();
    expect(sent[1]).toEqual(sent[0]);
    expect(push).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toMatch(ALREADY_SAVED);
    expect(screen.getByRole('link', { name: /open the goods received list/i }).getAttribute('href')).toBe(LIST);
    fireEvent.click(screen.getByRole('button', { name: /start a new note/i }));
    expect(reload).toHaveBeenCalledTimes(1); // a link to this same page would keep the form, and its key
  });

  it('a first answer goes to the list', async () => {
    await openForm();
    await submit();
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith(LIST);
  });

  // A 500 can be a COMMIT whose outcome is unknown, and an earlier send may still be running behind a 503.
  it.each([[500, 'An unexpected error occurred'], [503, 'Another request is changing this record — retry in a moment.']])(
    'a %i from the app does not say what became of the receipt: not confirmed, and the resend books once', async (status, message) => {
      after = (n) => (n === 1 ? refusal(status, message) : null);
      await openForm();
      await submit();
      expect(screen.getByText(UNCONFIRMED)).toBeTruthy();
      expect(screen.queryByText(message)).toBeNull();
      expect(screen.queryAllByText(/wait a moment/i)).toHaveLength(status === 503 ? 1 : 0); // what a 503 asks for
      await submit();
      expect(screen.queryByText(UNCONFIRMED)).toBeNull();
      expect(screen.queryByText(/wait a moment/i)).toBeNull();
      expect(bookings).toHaveLength(1);
    });

  // A refusal says the key was free when it was judged, not that the lost send will not still arrive.
  it.each([[400, 'A valid receipt date is required'], [403, 'CSRF token mismatch'], [404, 'Purchase order not found'],
    [409, 'This request is still being processed'], [503, 'Another request is changing this record']])(
    '"not confirmed" stays through another order and a %i, and goes once a send is answered', async (status, message) => {
      before = (n) => (n === 2 ? refusal(status, message) : null);
      after = (n) => (n === 1 ? lostAnswer() : null);
      await openForm();
      await submit();
      await pickAgain();
      expect(screen.getByText(UNCONFIRMED)).toBeTruthy();
      await submit();
      expect(screen.getByText(status === 503 ? /wait a moment/i : message)).toBeTruthy();
      expect(screen.getByText(UNCONFIRMED)).toBeTruthy();
      await pickAgain();
      expect(screen.queryAllByRole('alert').map((a) => a.textContent)).toEqual([expect.stringMatching(UNCONFIRMED)]);
      await submit();
      expect(screen.queryAllByRole('alert')).toHaveLength(0);
      expect(screen.getByRole('status').textContent).toMatch(ALREADY_SAVED);
    });

  it('a refusal with no lost answer before it is only that refusal', async () => {
    before = () => refusal(400, 'A valid receipt date is required');
    await openForm();
    await submit();
    expect(screen.queryAllByRole('alert').map((a) => a.textContent)).toEqual(['A valid receipt date is required']);
  });

  it('a form changed after a lost answer does not book a second receipt, and says to check the list', async () => {
    after = (n) => (n === 1 ? lostAnswer() : null);
    await openForm();
    await submit();
    quantity('2');
    await submit();
    expect(bookings).toHaveLength(1);
    expect(push).not.toHaveBeenCalled();
    expect(screen.getByText(/already saved.*goods received list.*new note/i)).toBeTruthy();
    expect(screen.queryByText(/idempotency/i)).toBeNull();
  });

  it('a correction after a refusal books once, under the same key', async () => {
    before = (n) => (n === 1 ? refusal(400, 'Received quantity exceeds the outstanding order quantity') : null);
    await openForm();
    await submit();
    expect(screen.getByText('Received quantity exceeds the outstanding order quantity')).toBeTruthy();
    expect(bookings).toHaveLength(0);
    quantity('2');
    await submit();
    expect(push).toHaveBeenCalledWith(LIST);
    expect(sent[0]!.key).toMatch(UUID);
    expect(sent[1]!.key).toBe(sent[0]!.key);
    expect(bookings.map((b) => JSON.parse(b.body).items[0].quantityReceived)).toEqual([2]);
  });

  it('a form still open after it saved (the list did not load) says so with a link to the list, and does not book again', async () => {
    push.mockRejectedValueOnce(new Error('chunk not found'));
    await openForm();
    expect(screen.getByRole('status').textContent).toBe(''); // there from the start, so that its text is read out
    await submit();
    expect(screen.getByRole('status').textContent).toMatch(/goods received note was saved/i);
    expect(screen.getByRole('link', { name: /open the goods received list/i }).getAttribute('href')).toBe(LIST);
    await submit();
    expect(screen.getByRole('status').textContent).toMatch(ALREADY_SAVED);
    expect(bookings).toHaveLength(1);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('sends nothing once its key is too old to be answered, counted from the first send, and says to check the list and open a new note', async () => {
    after = () => lostAnswer();
    await openForm();
    const opened = Date.now();
    const now = vi.spyOn(Date, 'now');
    const at = (ms: number) => now.mockReturnValue(opened + ms);
    at(5 * KEY_ANSWERS_MS); // a form left open unsent is not old
    await submit();
    at(6 * KEY_ANSWERS_MS - 1);
    await submit(); // the second send does not start the time again
    at(6 * KEY_ANSWERS_MS);
    fireEvent.click(button());
    expect(await screen.findByText(/check the goods received list.*new note/i)).toBeTruthy();
    expect(screen.queryByText(UNCONFIRMED)).toBeNull(); // it says to press the button again
    expect(button().disabled).toBe(false);
    expect(sent).toHaveLength(2);
    expect(bookings).toHaveLength(1);
    await pickAgain();
    expect(screen.getByText(/check the goods received list.*new note/i)).toBeTruthy(); // the earlier send is still unanswered
  });

  it('sends nothing once the clock was set back: how old the key is cannot be told', async () => {
    after = () => lostAnswer();
    await openForm();
    await submit();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 60 * 60 * 1000);
    fireEvent.click(button());
    expect(await screen.findByText(/clock.*check the goods received list.*new note/i)).toBeTruthy();
    expect(sent).toHaveLength(1);
  });

  it('a saved message does not stand beside the next error', async () => {
    push.mockRejectedValue(new Error('chunk not found'));
    await openForm();
    await submit();
    expect(screen.getByRole('status').textContent).toMatch(/was saved/);
    quantity('0');
    fireEvent.click(button());
    expect(screen.getByRole('alert').textContent).toBe('Enter at least one received quantity');
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('a saved message goes when another order is picked: it is not about that one', async () => {
    push.mockRejectedValue(new Error('chunk not found'));
    await openForm();
    await submit();
    expect(screen.getByRole('status').textContent).toMatch(/was saved/);
    fireEvent.change(screen.getByLabelText(/Purchase order/), { target: { value: '' } });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('every message is brought into view, the same one again too', async () => {
    const scroll = vi.fn();
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(scroll);
    after = () => lostAnswer();
    await openForm();
    expect(scroll).not.toHaveBeenCalled(); // nothing to show yet
    quantity('0');
    for (const times of [1, 2]) {
      fireEvent.click(button());
      expect(scroll).toHaveBeenCalledTimes(times);
    }
    quantity('5');
    for (let i = 0; i < 2; i += 1) {
      await submit();
      const seen = scroll.mock.contexts.at(-1) as HTMLElement;
      expect(seen.textContent).toMatch(UNCONFIRMED);
      scroll.mockClear();
    }
    after = () => null;
    await submit();
    expect((scroll.mock.contexts.at(-1) as HTMLElement).textContent).toMatch(ALREADY_SAVED);
  });

  it('a newly opened form has a new key: a second receipt of the same quantity books', async () => {
    await openForm();
    await submit();
    cleanup();
    await openForm();
    await submit();
    expect(sent[1]!.body).toBe(sent[0]!.body);
    expect(sent[1]!.key).toMatch(UUID);
    expect(sent[1]!.key).not.toBe(sent[0]!.key);
    expect(bookings).toHaveLength(2);
  });
});

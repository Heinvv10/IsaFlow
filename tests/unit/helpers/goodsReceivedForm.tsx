/** The new goods received note form over a server that keeps the route's key rule. The test file mocks next/router, AppLayout and apiFetch. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { apiFetch } from '@/lib/apiFetch';
import NewGoodsReceivedPage from '../../../pages/accounting/goods-received/new';

const ok = (data: unknown, status = 200, headers?: Record<string, string>) => new Response(JSON.stringify({ success: true, data }), { status, headers });
export const refusal = (status: number, message: string) => new Response(JSON.stringify({ success: false, error: { code: 'X', message } }), { status });

export const bookings: Array<{ key: string; body: string }> = [];
export const sent: Array<{ key: string; body: string }> = [];
/** What a test sets: an answer instead of booking, an answer after booking, and how much of the order's 10 is received as the order shows it. */
export const server: { before: (attempt: number) => Response | null; after: (attempt: number) => Response | null; received: number } =
  { before: () => null, after: () => null, received: 0 };

/** One booking per key, the first answer again for the same body, 422 for another. Without a key it books every request, as the route did
 *  before it required one. */
async function answer(init: RequestInit): Promise<Response> {
  const key = new Headers(init.headers).get('Idempotency-Key') ?? '';
  const body = String(init.body);
  sent.push({ key, body });
  const attempt = sent.length;
  const refused = server.before(attempt);
  if (refused) return refused;
  const first = key ? bookings.find((b) => b.key === key) : undefined;
  if (first && first.body !== body) return refusal(422, 'Idempotency key reused with a different request');
  if (!first) bookings.push({ key, body });
  const lost = server.after(attempt);
  if (lost) return lost;
  return ok({ id: 'g1', grn_number: 'GRN-00012' }, 201, first ? { 'Idempotent-Replayed': 'true' } : undefined);
}

export function useGoodsReceivedServer(): void {
  beforeEach(() => {
    bookings.length = 0; sent.length = 0;
    Object.assign(server, { before: () => null, after: () => null, received: 0 });
    vi.mocked(apiFetch).mockReset().mockImplementation(async (url: unknown, init?: unknown) => {
      const u = String(url);
      if (u.includes('/purchase-orders?status=approved')) return ok([{ id: 'po1', po_number: 'PO-1', supplier_name: 'Acme' }, { id: 'po2', po_number: 'PO-2', supplier_name: 'Beta' }]);
      if (u.includes('/purchase-orders?status=')) return ok([]);
      if (u.includes('/purchase-orders/po1')) return ok({ items: [{ id: 'pi1', description: 'Bolts', quantity: 10, quantity_received: server.received }] });
      if (u.includes('/purchase-orders/po2')) return ok({ items: [{ id: 'pi2', description: 'Nuts', quantity: 4, quantity_received: 0 }] });
      return answer(init as RequestInit);
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });
}

export async function openForm() {
  render(<NewGoodsReceivedPage />);
  await waitFor(() => expect(screen.getByRole('option', { name: /PO-1/ })).toBeTruthy());
  fireEvent.change(screen.getByLabelText(/Purchase order/), { target: { value: 'po1' } });
  await waitFor(() => expect(screen.getByText('Bolts')).toBeTruthy());
}
export async function pickAgain() {
  fireEvent.change(screen.getByLabelText(/Purchase order/), { target: { value: '' } });
  await waitFor(() => expect(screen.queryByText('Bolts')).toBeNull());
  fireEvent.change(screen.getByLabelText(/Purchase order/), { target: { value: 'po1' } });
  await waitFor(() => expect(screen.getByText('Bolts')).toBeTruthy());
}
export async function pickOther() {
  fireEvent.change(screen.getByLabelText(/Purchase order/), { target: { value: 'po2' } });
  await waitFor(() => expect(screen.getByText('Nuts')).toBeTruthy());
}
export const button = () => screen.getByRole('button', { name: /Create GRN|Saving/ }) as HTMLButtonElement;
export const quantity = (value: string) => fireEvent.change(screen.getByRole('spinbutton'), { target: { value } });
export async function submit() {
  const n = sent.length;
  fireEvent.click(button());
  await waitFor(() => expect(sent).toHaveLength(n + 1));
  await waitFor(() => expect(button().disabled).toBe(false));
}
export const UNCONFIRMED = /not confirmed whether.*saved.*Create GRN again here.*not be booked twice.*leave or reload this page, check the goods received list first/i;
export const ALREADY_SAVED = /already saved as GRN-00012.*nothing was added now/i;
export const lostAnswer = (): never => { throw new TypeError('Failed to fetch'); };

/**
 * The New Sales Order modal and per-line VAT (migration 1064): the quote modal's line grid (a VAT type per line, "Amounts
 * are", one VAT row per type), and a body per mode: Excluding -> amounts_are exclusive + each line's vat_type; Including
 * -> the gross price unchanged, inclusive; No VAT (a company not registered) -> untyped lines, tax_rate 0. Never a
 * tax_rate of 15, no hard-coded "VAT 15%", and a zero-rated / exempt customer's default is sent, not forced standard.
 * Real page; only the network is scripted.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { pickOption } from '../helpers/kitPick';
import { apiFetch } from '@/lib/apiFetch';
import { CompanyContext } from '@/contexts/CompanyContext';
import SalesOrdersPage from '@/../pages/accounting/customer-sales-orders/index';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: {}, push: vi.fn(), replace: vi.fn(), pathname: '/' }) }));
vi.mock('@/lib/logger', () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const CUSTOMERS = [{ id: 'c1', name: 'Acme', default_vat_type: null }, { id: 'c2', name: 'Exempt Trust', default_vat_type: 'exempt' }];
beforeEach(() => {
  vi.mocked(apiFetch).mockReset().mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return json({ success: true, data: {} });
    const one = /customers\?id=([^&]+)/.exec(String(url));
    if (one) return json({ success: true, data: CUSTOMERS.find((c) => c.id === decodeURIComponent(one[1]!)) ?? null });
    if (String(url).startsWith('/api/accounting/customers')) return json({ success: true, data: CUSTOMERS });
    return json({ success: true, data: { orders: [], total: 0 } });
  });
});
afterEach(() => { cleanup(); });

type Sent = { amounts_are: string; items: Array<Record<string, unknown>> };
const posts = () => vi.mocked(apiFetch).mock.calls.filter(([, init]) => init?.method === 'POST');
const sent = async (): Promise<Sent> => {
  await waitFor(() => expect(posts().length).toBe(1));
  return JSON.parse(String(posts()[0]![1]?.body)) as Sent;
};
function renderPage(vatPeriod: string) {
  return render(<CompanyContext.Provider value={{ activeCompany: { id: 'co-1', vatPeriod }, loading: false } as never}><SalesOrdersPage /></CompanyContext.Provider>);
}
async function openAndFill(qty: string, price: string, customer = 'c1') {
  fireEvent.click((await screen.findAllByRole('button', { name: /New Sales Order/i }))[0]!);
  const select = screen.getAllByRole('combobox').find((s) => s.querySelector('option[value=""]')?.textContent?.includes('Select a customer'))!;
  await waitFor(() => expect(select.querySelectorAll('option').length).toBeGreaterThan(1));
  fireEvent.change(select, { target: { value: customer } });
  fireEvent.change(screen.getAllByPlaceholderText('Item description')[0]!, { target: { value: 'Widget' } });
  fireEvent.change(screen.getByLabelText('Quantity, line 1'), { target: { value: qty } });
  fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: price } });
}
const createButton = () => screen.getAllByRole('button', { name: /Create Sales Order/i }).at(-1)! as HTMLButtonElement;
/** Save waits while the picked customer's VAT default is read (useCustomerLookup). */
const create = async () => { await waitFor(() => expect(createButton().disabled).toBe(false)); fireEvent.click(createButton()); };
const dialog = () => screen.getByRole('dialog');
const figure = (label: string) => {
  const rows = Array.from(within(dialog()).getByRole('region', { name: 'Invoice totals' }).querySelectorAll('div'));
  const hit = rows.find((r) => r.children.length === 2 && (r.children[0]!.textContent ?? '').startsWith(label));
  return (hit?.children[1]!.textContent ?? `no row "${label}"`).replace(/[^\d.]/g, '');
};
const noRate15 = (b: Sent) => expect(b.items.some((l) => Number(l.tax_rate) === 15)).toBe(false);

it('Excluding VAT: 1 x R10 shows VAT 1.50 / total 11.50 and sends exclusive with the line\'s vat_type, no tax_rate', async () => {
  renderPage('bi-monthly');
  await openAndFill('1', '10');
  expect([figure('VAT (15%)'), figure('Total')]).toEqual(['1.50', '11.50']);
  expect(within(dialog()).queryByText(/VAT 15%/)).toBeNull(); // the old hard-coded rate line is gone
  await create();
  const body = await sent();
  expect(body.amounts_are).toBe('exclusive');
  expect(body.items).toEqual([expect.objectContaining({ description: 'Widget', quantity: 1, unit_price: 10, vat_type: 'standard' })]);
  expect('tax_rate' in body.items[0]!).toBe(false);
});

it('Including VAT: 3 x R10 totals R30.00 and sends the gross price unchanged, inclusive, with its vat_type', async () => {
  renderPage('bi-monthly');
  await openAndFill('3', '10');
  await pickOption('Amounts are', /Including VAT/);
  fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '10' } });
  expect([figure('Subtotal'), figure('Total')]).toEqual(['26.09', '30.00']);
  await create();
  const body = await sent();
  expect([body.amounts_are, body.items[0]!.unit_price, body.items[0]!.vat_type]).toEqual(['inclusive', 10, 'standard']);
  noRate15(body);
});

it('an exempt customer\'s line is sent exempt (its default), not forced standard', async () => {
  renderPage('bi-monthly');
  await openAndFill('1', '100', 'c2');
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'VAT type, line 1' }).textContent).toMatch(/^Exempt/));
  await create();
  const body = await sent();
  expect(body.items[0]!.vat_type).toBe('exempt');
  noRate15(body);
});

it('No VAT (a company not registered): no VAT column, untyped lines with tax_rate 0, exclusive, total = the net', async () => {
  renderPage('none');
  await openAndFill('3', '10');
  expect(screen.queryByRole('combobox', { name: /^VAT type/ })).toBeNull();
  expect(within(dialog()).queryByText(/VAT \(15%\)/)).toBeNull();
  expect(figure('Total')).toBe('30.00');
  await create();
  const body = await sent();
  expect(body.amounts_are).toBe('exclusive');
  expect(body.items.map((l) => [l.tax_rate, 'vat_type' in l])).toEqual([[0, false]]);
});

it('CREATE: Save is held while the picked customer\'s VAT default is read, then sends its type', async () => {
  let answer: (r: Response) => void = () => undefined;
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return json({ success: true, data: {} });
    if (/customers\?id=/.test(String(url))) return new Promise<Response>((r) => { answer = r; });
    if (String(url).startsWith('/api/accounting/customers')) return json({ success: true, data: CUSTOMERS });
    return json({ success: true, data: { orders: [], total: 0 } });
  });
  renderPage('bi-monthly');
  await openAndFill('1', '100', 'c2');
  await new Promise((r) => setTimeout(r, 30));
  expect(createButton().disabled).toBe(true);
  fireEvent.click(createButton());
  expect(posts()).toHaveLength(0);
  answer(json({ success: true, data: CUSTOMERS[1] }));
  await create();
  expect((await sent()).items[0]!.vat_type).toBe('exempt');
});

it('No VAT with the customer read failing: Save is not held (a non-vendor\'s lines carry no type), tax_rate 0 sent', async () => {
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return json({ success: true, data: {} });
    if (/customers\?id=/.test(String(url))) return json({ success: false, error: { message: 'boom' } }, 500);
    if (String(url).startsWith('/api/accounting/customers')) return json({ success: true, data: CUSTOMERS });
    return json({ success: true, data: { orders: [], total: 0 } });
  });
  renderPage('none');
  await openAndFill('2', '10');
  await create();
  const body = await sent();
  expect(body.items.map((l) => [l.tax_rate, 'vat_type' in l])).toEqual([[0, false]]);
  expect(screen.queryByText(/Pick a VAT type/)).toBeNull();
});

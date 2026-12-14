/**
 * The sales-order detail page and per-line VAT (migration 1063): each line's stored VAT type ("Exempt", not 0%), the
 * order's "Amounts are", an inclusive order's gross price and net amount labelled so the figures foot; the draft edit
 * sends each stored line's id and type (an unchanged edit keeps the stored figures); and Create Invoice shows the
 * conversion's warning (SALES_ORDER_TOTAL_CHANGED) instead of navigating past it. Real page; only the network is scripted.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { pickOption } from '../helpers/kitPick';
import { apiFetch } from '@/lib/apiFetch';
import { CompanyContext } from '@/contexts/CompanyContext';
import SalesOrderDetailPage from '@/../pages/accounting/customer-sales-orders/[id]';

const push = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: { id: 'so-1' }, push, replace: vi.fn(), pathname: '/' }) }));
vi.mock('@/lib/logger', () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const line = (o: Record<string, unknown>) => ({ id: 'it-1', description: 'Day rate', quantity: 3, unitPrice: 10, taxRate: 15, lineTotal: 26.09, vatType: 'standard', taxAmount: 3.91, ...o });
const order = (o: Record<string, unknown> = {}) => ({
  id: 'so-1', orderNumber: 'SO-00007', customerId: 'c1', customerName: 'Acme', orderDate: '2026-11-11', deliveryDate: '2026-12-01', reference: 'PO-7',
  notes: 'Deliver Monday', internalNotes: 'Call first', status: 'draft', subtotal: 56.09, taxAmount: 3.91, totalAmount: 60, amountsAre: 'inclusive',
  items: [line({}), line({ id: 'it-2', description: 'Rent', quantity: 1, unitPrice: 30, taxRate: 0, lineTotal: 30, vatType: 'exempt', taxAmount: 0 })], ...o,
});
let current: Record<string, unknown> = order();
let invoiceResult: Record<string, unknown> = { invoiceId: 'inv-1', warnings: [] };
/** The single-customer GET (useCustomerLookup): its answer, or a pending promise / failure. */
let lookup: () => Promise<Response> = async () => json({ success: true, data: { id: 'c1', name: 'Acme', default_vat_type: null } });
let list: Record<string, unknown>[] = [{ id: 'c1', name: 'Acme' }];
beforeEach(() => {
  push.mockClear();
  current = order();
  invoiceResult = { invoiceId: 'inv-1', warnings: [] };
  lookup = async () => json({ success: true, data: { id: 'c1', name: 'Acme', default_vat_type: null } });
  list = [{ id: 'c1', name: 'Acme' }];
  vi.mocked(apiFetch).mockReset().mockImplementation(async (url, init) => {
    if (String(url).includes('customer-sales-orders-action')) return json({ success: true, data: invoiceResult });
    if (init?.method === 'PUT') return json({ success: true, data: current });
    if (String(url).includes('/api/accounting/customers?id=')) return lookup();
    if (String(url).startsWith('/api/accounting/customers')) return json({ success: true, data: list });
    return json({ success: true, data: current });
  });
});
afterEach(() => { cleanup(); });

const render0 = () => render(<CompanyContext.Provider value={{ activeCompany: { id: 'co-1', vatPeriod: 'bi-monthly' }, loading: false } as never}><SalesOrderDetailPage /></CompanyContext.Provider>);
const rowOf = (text: string) => screen.getByText(text).closest('tr')!;

it('shows each line\'s stored VAT type (exempt reads "Exempt", not 0%) and the mode; inclusive labels the gross price and net amount', async () => {
  render0();
  await screen.findByText('SO-00007');
  expect(within(rowOf('Rent')).getByText('Exempt')).toBeTruthy();
  expect(within(rowOf('Rent')).queryByText('0%')).toBeNull();
  expect(within(rowOf('Day rate')).getByText('Standard (15%)')).toBeTruthy();
  expect(screen.getByText('Including VAT')).toBeTruthy();
  expect(screen.getByRole('columnheader', { name: 'Unit Price (incl. VAT)' })).toBeTruthy();
  expect(screen.getByRole('columnheader', { name: 'Amount (excl. VAT)' })).toBeTruthy();
  // The figures foot: nets 26.09 + 30.00 = the subtotal 56.09; VAT 3.91; total 60.00 = 3 x R10 gross + 30.
  expect(within(rowOf('Day rate')).getByText(/26\.09/)).toBeTruthy();
  const totals = within(screen.getByRole('region', { name: 'Order totals' }));
  expect([totals.getByText(/56\.09/), totals.getByText(/3\.91/), totals.getByText(/60\.00/)].length).toBe(3);
});

it('the draft edit sends each stored line\'s id and type, the mode unchanged (an unchanged edit keeps the figures)', async () => {
  render0();
  fireEvent.click(await screen.findByRole('button', { name: /Edit/ }));
  await screen.findByText('Change the order details below');
  await waitFor(() => expect(screen.getAllByRole('option', { name: 'Acme' }).length).toBeGreaterThan(0));
  fireEvent.click(screen.getByRole('button', { name: /Save Sales Order/ }));
  await waitFor(() => expect(vi.mocked(apiFetch).mock.calls.some(([, i]) => i?.method === 'PUT')).toBe(true));
  const body = JSON.parse(String(vi.mocked(apiFetch).mock.calls.find(([, i]) => i?.method === 'PUT')![1]!.body)) as { id: string; amounts_are: string; items: Record<string, unknown>[] };
  expect(body.id).toBe('so-1');
  expect(body.amounts_are).toBe('inclusive');
  expect(body.items.map((l) => [l.id, l.vat_type, l.unit_price, l.quantity])).toEqual([['it-1', 'standard', 10, 3], ['it-2', 'exempt', 30, 1]]);
  expect(body.items.some((l) => 'tax_rate' in l)).toBe(false);
});

it('Create Invoice with a SALES_ORDER_TOTAL_CHANGED warning shows it and does not navigate past it; the link opens the invoice', async () => {
  current = order({ status: 'confirmed' });
  invoiceResult = { invoiceId: 'inv-9', warnings: [{ code: 'SALES_ORDER_TOTAL_CHANGED', message: 'The invoice totals 115.00, not the order\'s 114.00.' }] };
  render0();
  fireEvent.click(await screen.findByRole('button', { name: /Create Invoice/ }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toMatch(/not the order's 114\.00/);
  expect(push).not.toHaveBeenCalled();
  fireEvent.click(within(alert).getByRole('button', { name: 'Open the invoice' }));
  expect(push).toHaveBeenCalledWith('/accounting/customer-invoices/inv-9');
});

it('Create Invoice with no warning opens the invoice', async () => {
  current = order({ status: 'confirmed' });
  render0();
  fireEvent.click(await screen.findByRole('button', { name: /Create Invoice/ }));
  await waitFor(() => expect(push).toHaveBeenCalledWith('/accounting/customer-invoices/inv-1'));
});

const putBody = () => JSON.parse(String(vi.mocked(apiFetch).mock.calls.find(([, i]) => i?.method === 'PUT')![1]!.body)) as Record<string, unknown> & { items: Record<string, unknown>[] };
const openEdit = async () => {
  render0();
  fireEvent.click(await screen.findByRole('button', { name: /Edit/ }));
  await screen.findByText('Change the order details below');
};
const saveButton = () => screen.getByRole('button', { name: /Save Sales Order/ }) as HTMLButtonElement;
const save = async () => {
  await waitFor(() => expect(saveButton().disabled).toBe(false));
  fireEvent.click(saveButton());
  await waitFor(() => expect(vi.mocked(apiFetch).mock.calls.some(([, i]) => i?.method === 'PUT')).toBe(true));
};
const addLine = (description: string, price: string) => {
  fireEvent.click(screen.getByRole('button', { name: /Add line/i }));
  const n = screen.getAllByPlaceholderText('Item description').length;
  fireEvent.change(screen.getAllByPlaceholderText('Item description')[n - 1]!, { target: { value: description } });
  fireEvent.change(screen.getByLabelText(`Unit price, line ${n}`), { target: { value: price } });
};

it('M1: the edit sends the stored internal notes, delivery date, reference and notes back unchanged', async () => {
  await openEdit();
  await save();
  const b = putBody();
  expect([b.internal_notes, b.delivery_date, b.reference, b.notes]).toEqual(['Call first', '2026-12-01', 'PO-7', 'Deliver Monday']);
});

it('M2: a customer beyond the first 200 shows in the select and its exempt default types a new line (read from its own record)', async () => {
  current = order({ customerId: 'c9', customerName: 'Far Customer' });
  list = [{ id: 'c1', name: 'Acme' }]; // the list does not hold c9
  lookup = async () => json({ success: true, data: { id: 'c9', name: 'Far Customer', default_vat_type: 'exempt' } });
  await openEdit();
  const select = screen.getByLabelText('Customer *') as HTMLSelectElement;
  expect(select.value).toBe('c9');
  expect(select.selectedOptions[0]!.textContent).toBe('Far Customer');
  addLine('Extra', '5');
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'VAT type, line 3' }).textContent).toMatch(/^Exempt/));
  await save();
  expect(putBody().items[2]!.vat_type).toBe('exempt');
});

it('M1 (rounds 3-4): the customer read fails: the new line shows NO type, Save is held, and picking Standard (the type a guess would have shown) clears it', async () => {
  lookup = async () => json({ success: false, error: { message: 'boom' } }, 500);
  await openEdit(); // stored: a standard line and an exempt one
  addLine('Extra', '5');
  expect(await screen.findByText(/pick a VAT type for each new line before saving/)).toBeTruthy();
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'VAT type, line 3' }).textContent).toMatch(/Choose/));
  expect(screen.getByRole('combobox', { name: 'VAT type, line 3' }).textContent).not.toMatch(/Standard/);
  await waitFor(() => expect(saveButton().disabled).toBe(false));
  fireEvent.click(saveButton());
  expect((await screen.findByRole('alert')).textContent).toBe('Pick a VAT type for line 3: the customer\'s VAT default could not be read.');
  expect(vi.mocked(apiFetch).mock.calls.some(([, i]) => i?.method === 'PUT')).toBe(false); // never the 400 the server would give
  fireEvent.click(screen.getByRole('combobox', { name: 'VAT type, line 3' }));
  fireEvent.click(within(await screen.findByRole('listbox')).getByRole('option', { name: /^Standard/ }));
  await save();
  expect(putBody().items.map((l) => l.vat_type)).toEqual(['standard', 'exempt', 'standard']);
});

it('M1 (round 4): the customer read fails on a standard-only order too: the new line must be picked, never sent typeless or guessed', async () => {
  lookup = async () => json({ success: false, error: { message: 'boom' } }, 500);
  current = order({ amountsAre: 'exclusive', items: [line({ unitPrice: 100, quantity: 1, lineTotal: 100, taxAmount: 15 })] });
  await openEdit();
  addLine('Extra', '5');
  await waitFor(() => expect(saveButton().disabled).toBe(false));
  fireEvent.click(saveButton());
  expect((await screen.findByRole('alert')).textContent).toMatch(/Pick a VAT type for line 2/);
  expect(vi.mocked(apiFetch).mock.calls.some(([, i]) => i?.method === 'PUT')).toBe(false);
});

it('round 4: with the customer default unknown, switching to Including VAT leaves the unpicked line\'s price unconverted (no guessed 15%)', async () => {
  lookup = async () => json({ success: false, error: { message: 'boom' } }, 500);
  current = order({ amountsAre: 'exclusive', items: [line({ unitPrice: 100, quantity: 1, lineTotal: 100, taxAmount: 15 })] });
  await openEdit();
  addLine('Extra', '50');
  await screen.findByText(/pick a VAT type for each new line/);
  await pickOption('Amounts are', /Including VAT/);
  expect((screen.getByLabelText('Unit price, line 1') as HTMLInputElement).value).toBe('115'); // the stored standard line converts
  expect((screen.getByLabelText('Unit price, line 2') as HTMLInputElement).value).toBe('50'); // the unpicked one does not
});

it('M2: Save waits while the customer\'s default is being read', async () => {
  let answer: (r: Response) => void = () => undefined;
  lookup = () => new Promise<Response>((r) => { answer = r; });
  await openEdit();
  await new Promise((r) => setTimeout(r, 30));
  expect(saveButton().disabled).toBe(true);
  answer(json({ success: true, data: { id: 'c1', name: 'Acme', default_vat_type: null } }));
  await waitFor(() => expect(saveButton().disabled).toBe(false));
});

it('L1: moving the date across a rate change with the lines unchanged says the stored figures are kept', async () => {
  current = order({ orderDate: '2018-03-31', amountsAre: 'exclusive', items: [line({ unitPrice: 100, quantity: 1, lineTotal: 100, taxRate: 14, taxAmount: 14 })] });
  await openEdit();
  expect(screen.queryByText(/keeps its stored figures/)).toBeNull();
  const date = screen.getByRole('textbox', { name: /Order Date/ });
  fireEvent.change(date, { target: { value: '11 Nov 2026' } });
  fireEvent.blur(date);
  expect(await screen.findByText(/keeps its stored figures at 14% VAT/)).toBeTruthy();
});

it('L2 / L3: the header wraps at phone width and the lines are labelled cards below lg', async () => {
  render0();
  await screen.findByText('SO-00007');
  expect(screen.getByTestId('order-header').className.split(/\s+/)).toContain('flex-wrap');
  const table = screen.getByRole('table', { name: 'Sales order lines' });
  expect(table.className.split(/\s+/)).toContain('table-cards');
  // From lg up the six columns scroll inside their wrapper; below lg (globals.css table-cards, max-width 1023px) they are cards.
  expect(table.parentElement!.className.split(/\s+/)).toEqual(expect.arrayContaining(['lg:overflow-x-auto']));
  expect(table.parentElement!.className.split(/\s+/)).not.toContain('overflow-x-auto');
  expect([...table.querySelectorAll('tbody tr:first-child td')].map((td) => td.getAttribute('data-label')))
    .toEqual([null, 'Qty', 'Unit price (incl. VAT)', 'VAT type', 'VAT', 'Amount (excl. VAT)']);
});

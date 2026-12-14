/**
 * The sales-order detail page and per-line VAT (migration 1063): each line's stored VAT type ("Exempt", not 0%), the
 * order's "Amounts are", an inclusive order's gross price and net amount labelled so the figures foot; the draft edit
 * sends each stored line's id and type (an unchanged edit keeps the stored figures); and Create Invoice shows the
 * conversion's warning (SALES_ORDER_TOTAL_CHANGED) instead of navigating past it. Real page; only the network is scripted.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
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
  id: 'so-1', orderNumber: 'SO-00007', customerId: 'c1', customerName: 'Acme', orderDate: '2026-11-11', deliveryDate: null, reference: null,
  notes: null, status: 'draft', subtotal: 56.09, taxAmount: 3.91, totalAmount: 60, amountsAre: 'inclusive',
  items: [line({}), line({ id: 'it-2', description: 'Rent', quantity: 1, unitPrice: 30, taxRate: 0, lineTotal: 30, vatType: 'exempt', taxAmount: 0 })], ...o,
});
let current: Record<string, unknown> = order();
let invoiceResult: Record<string, unknown> = { invoiceId: 'inv-1', warnings: [] };
beforeEach(() => {
  push.mockClear();
  current = order();
  invoiceResult = { invoiceId: 'inv-1', warnings: [] };
  vi.mocked(apiFetch).mockReset().mockImplementation(async (url, init) => {
    if (String(url).includes('customer-sales-orders-action')) return json({ success: true, data: invoiceResult });
    if (init?.method === 'PUT') return json({ success: true, data: current });
    if (String(url).startsWith('/api/accounting/customers')) return json({ success: true, data: [{ id: 'c1', name: 'Acme', default_vat_type: null }] });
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

/**
 * The recurring invoice pages and per-line VAT (migration 1068), the real pages with only the network scripted:
 *   new   the shared grid (a VAT type per line, "Amounts are", one VAT row per type), the summary = the grid's totals,
 *         and a body per mode: Excluding -> amountsAre exclusive + each line's vatType; Including -> the gross price
 *         unchanged; No VAT (not registered) -> untyped lines, taxRate 0. Never a header taxRate of 15.
 *   edit  a typed template resent with its types and mode; a LEGACY template left as loaded resent with no types (kept as
 *         stored); a changed one with every type; a cleared description sent as '' (cleared, not kept).
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { pickOption } from '../helpers/kitPick';
import { apiFetch } from '@/lib/apiFetch';
import { CompanyContext } from '@/contexts/CompanyContext';
import NewRecurringInvoicePage from '@/../pages/accounting/recurring-invoices/new';
import EditRecurringInvoicePage from '@/../pages/accounting/recurring-invoices/[id]';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: { id: 'ri-1' }, push: vi.fn(async () => true), replace: vi.fn(), pathname: '/', isReady: true }) }));
vi.mock('@/lib/logger', () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const CUSTOMERS = [{ id: 'c1', name: 'Acme', default_vat_type: null }, { id: 'c2', name: 'Trust Ltd', default_vat_type: 'exempt' }];
let template: Record<string, unknown> = {};
beforeEach(() => {
  vi.mocked(apiFetch).mockReset().mockImplementation(async (url, init) => {
    if (init?.method === 'POST' || init?.method === 'PUT') return json({ success: true, data: {} });
    const one = /customers\?id=([^&]+)/.exec(String(url));
    if (one) return json({ success: true, data: CUSTOMERS.find((c) => c.id === decodeURIComponent(one[1]!)) ?? null });
    if (String(url).startsWith('/api/accounting/customers')) return json({ success: true, data: CUSTOMERS });
    return json({ success: true, data: { items: [template], total: 1 } });
  });
});
afterEach(() => { cleanup(); });

type Sent = { amountsAre?: string; taxRate?: number; description?: string; lineItems: Array<Record<string, unknown>> };
const sentWith = async (method: string): Promise<Sent> => {
  await waitFor(() => expect(vi.mocked(apiFetch).mock.calls.filter(([, i]) => i?.method === method)).toHaveLength(1));
  return JSON.parse(String(vi.mocked(apiFetch).mock.calls.find(([, i]) => i?.method === method)![1]!.body)) as Sent;
};
const page = (ui: React.ReactNode, vatPeriod = 'bi-monthly') =>
  render(<CompanyContext.Provider value={{ activeCompany: { id: 'co-1', vatPeriod }, loading: false } as never}>{ui}</CompanyContext.Provider>);
const submitButton = (name: RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const submit = async (name: RegExp) => { await waitFor(() => expect(submitButton(name).disabled).toBe(false)); fireEvent.click(submitButton(name)); };
const summary = (label: string) => {
  const row = screen.getByText('Template Summary').closest('div')!.parentElement!;
  const hit = Array.from(row.querySelectorAll('div')).find((d) => d.children.length === 2 && d.children[0]!.textContent === label);
  return (hit?.children[1]!.textContent ?? `no row ${label}`).replace(/[^\d.]/g, '');
};

async function fillNew(qty: string, price: string) {
  const select = screen.getByLabelText('Customer *') as HTMLSelectElement;
  await waitFor(() => expect(select.querySelectorAll('option').length).toBeGreaterThan(1));
  fireEvent.change(select, { target: { value: 'c1' } });
  fireEvent.change(screen.getByLabelText('Description, line 1'), { target: { value: 'Retainer' } });
  fireEvent.change(screen.getByLabelText('Quantity, line 1'), { target: { value: qty } });
  fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: price } });
}

describe('new recurring invoice', () => {
  it('Excluding: 1 x R10 shows VAT 1.50 / R11.50 and sends exclusive with the line\'s vatType, no taxRate', async () => {
    page(<NewRecurringInvoicePage />);
    await fillNew('1', '10');
    expect([summary('VAT'), summary('Total per Run')]).toEqual(['1.50', '11.50']);
    await submit(/Create Recurring Invoice/);
    const b = await sentWith('POST');
    expect(b.amountsAre).toBe('exclusive');
    expect('taxRate' in b).toBe(false);
    expect(b.lineItems).toEqual([{ description: 'Retainer', quantity: 1, unitPrice: 10, lineNo: 1, vatType: 'standard' }]);
  });

  it('Including: 3 x R10 totals R30.00 and sends the gross price unchanged, inclusive', async () => {
    page(<NewRecurringInvoicePage />);
    await fillNew('3', '10');
    await pickOption('Amounts are', /Including VAT/);
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '10' } });
    await waitFor(() => expect(summary('Total per Run')).toBe('30.00'));
    expect(summary('Subtotal')).toBe('26.09');
    await submit(/Create Recurring Invoice/);
    const b = await sentWith('POST');
    expect(b.amountsAre).toBe('inclusive');
    expect(b.lineItems[0]).toMatchObject({ quantity: 3, unitPrice: 10, vatType: 'standard' });
  });

  it('a mixed standard + exempt template shows one VAT row per type and sends each line\'s type', async () => {
    page(<NewRecurringInvoicePage />);
    await fillNew('1', '100');
    fireEvent.click(screen.getByRole('button', { name: /Add line/ }));
    fireEvent.change(screen.getByLabelText('Description, line 2'), { target: { value: 'Rent' } });
    fireEvent.change(screen.getByLabelText('Unit price, line 2'), { target: { value: '30' } });
    await pickOption('VAT type, line 2', /Exempt/);
    await waitFor(() => expect(summary('Total per Run')).toBe('145.00'));
    expect(within(screen.getByRole('region', { name: 'Invoice totals' })).getByText(/Exempt/)).toBeTruthy();
    await submit(/Create Recurring Invoice/);
    expect((await sentWith('POST')).lineItems.map((l) => l.vatType)).toEqual(['standard', 'exempt']);
  });

  it('No VAT (company not registered): no VAT, untyped lines, no taxRate and noVat (a registration since is refused by the server)', async () => {
    page(<NewRecurringInvoicePage />, 'none');
    await fillNew('3', '10');
    expect([summary('VAT'), summary('Total per Run')]).toEqual(['0.00', '30.00']);
    expect(screen.queryByLabelText('VAT type, line 1')).toBeNull();
    await submit(/Create Recurring Invoice/);
    const b = await sentWith('POST');
    expect(b).toMatchObject({ amountsAre: 'exclusive', noVat: true });
    expect('taxRate' in b).toBe(false);
    expect(b.lineItems[0]!.vatType).toBeUndefined();
  });
});

describe('edit recurring invoice', () => {
  const base = { id: 'ri-1', templateName: 'T', clientId: 'c1', frequency: 'monthly', nextRunDate: '2026-12-01', endDate: null, description: 'Monthly fee' };
  const open = async () => { page(<EditRecurringInvoicePage />); await screen.findByDisplayValue('Retainer'); };

  it('a TYPED template saved unchanged is resent with its types and mode', async () => {
    template = { ...base, amountsAre: 'inclusive', taxRate: 15, lineItems: [{ description: 'Retainer', quantity: 3, unitPrice: 10, vatType: 'exempt', amount: 30, taxAmount: 0, taxRate: 0 }] };
    await open();
    await submit(/Save Changes/);
    const b = await sentWith('PUT');
    expect(b.amountsAre).toBe('inclusive');
    expect(b.lineItems).toEqual([{ description: 'Retainer', quantity: 3, unitPrice: 10, lineNo: 1, vatType: 'exempt' }]);
  });

  it('a LEGACY template left as loaded is resent with no types; a changed one with every type', async () => {
    template = { ...base, amountsAre: null, taxRate: 14, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] };
    await open();
    await submit(/Save Changes/);
    expect((await sentWith('PUT')).lineItems).toEqual([{ description: 'Retainer', quantity: 1, unitPrice: 1000, lineNo: 1 }]);
    cleanup();
    vi.mocked(apiFetch).mockClear();
    await open();
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '900' } });
    await submit(/Save Changes/);
    expect((await sentWith('PUT')).lineItems).toEqual([{ description: 'Retainer', quantity: 1, unitPrice: 900, lineNo: 1, vatType: 'standard' }]);
  });

  it('a cleared description is sent as \'\' (the server clears it; a missing key would keep it)', async () => {
    template = { ...base, amountsAre: 'exclusive', taxRate: 15, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 10, vatType: 'standard', amount: 10, taxAmount: 1.5, taxRate: 15 }] };
    await open();
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: '' } });
    await submit(/Save Changes/);
    expect((await sentWith('PUT')).description).toBe('');
  });

  it('a LEGACY 14% template shows its STORED figures (R285.00, VAT 14%) and says so; the untouched save keeps it', async () => {
    template = { ...base, amountsAre: null, taxRate: 14, subtotal: 250, taxAmount: 35, totalAmount: 285,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 200 }, { description: 'Hosting', quantity: 1, unitPrice: 50 }] };
    await open();
    const totals = screen.getByRole('region', { name: 'Invoice totals' });
    expect(within(totals).getByText('VAT (14%)')).toBeTruthy();
    expect(totals.textContent?.replace(/\s/g, '')).toContain('R285.00');
    expect(totals.textContent?.replace(/\s/g, '')).not.toContain('R287.50');
    expect(screen.getByText(/keeps its stored figures \(total R\s?285\.00\) when saved/)).toBeTruthy();
    await submit(/Save Changes/);
    expect((await sentWith('PUT')).lineItems.map((l) => l.vatType)).toEqual([undefined, undefined]);
  });

  it('once a line changes, the page shows the re-priced figures and no kept notice', async () => {
    template = { ...base, amountsAre: null, taxRate: 14, subtotal: 250, taxAmount: 35, totalAmount: 285,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 200 }, { description: 'Hosting', quantity: 1, unitPrice: 50 }] };
    await open();
    fireEvent.change(screen.getByLabelText('Unit price, line 2'), { target: { value: '60' } });
    await waitFor(() => expect(screen.queryByText(/keeps its stored figures/)).toBeNull());
    expect(screen.getByRole('region', { name: 'Invoice totals' }).textContent?.replace(/\s/g, '')).toContain('R299.00');
  });

  it('a legacy 15% template of a company no longer registered: an untouched save sends no taxRate (kept at 15%), stored figures shown', async () => {
    template = { ...base, amountsAre: null, taxRate: 15, subtotal: 1000, taxAmount: 150, totalAmount: 1150, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] };
    page(<EditRecurringInvoicePage />, 'none');
    await screen.findByDisplayValue('Retainer');
    expect(screen.getByRole('region', { name: 'Invoice totals' }).textContent?.replace(/\s/g, '')).toContain('R1150.00');
    await submit(/Save Changes/);
    const b = await sentWith('PUT');
    expect('taxRate' in b).toBe(false);
    expect(b.lineItems[0]!.vatType).toBeUndefined();
  });

  it('a save that adds no line is not held while the customer\'s VAT default is still being read', async () => {
    template = { ...base, amountsAre: 'exclusive', taxRate: 15, subtotal: 10, taxAmount: 1.5, totalAmount: 11.5,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 10, vatType: 'standard', amount: 10, taxAmount: 1.5, taxRate: 15 }] };
    const real = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation(async (url, init) => (/customers\?id=/.test(String(url)) ? new Promise<Response>(() => undefined) : real(url, init)));
    await open();
    await submit(/Save Changes/);
    expect((await sentWith('PUT')).lineItems[0]).toMatchObject({ vatType: 'standard' });
  });

  it('a typed 14% template whose description only changes case still shows the kept R114.00 and the notice', async () => {
    template = { ...base, amountsAre: 'exclusive', taxRate: 14, subtotal: 100, taxAmount: 14, totalAmount: 114,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 100, vatType: 'standard', amount: 100, taxAmount: 14, taxRate: 14 }] };
    await open();
    fireEvent.change(screen.getByLabelText('Description, line 1'), { target: { value: 'RETAINER' } });
    expect(screen.getByText(/keeps its stored figures \(total R\s?114\.00\)/)).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Invoice totals' }).textContent?.replace(/\s/g, '')).toContain('R114.00');
  });

  it('a typed template of a company no longer registered shows that the run will refuse it', async () => {
    template = { ...base, amountsAre: 'exclusive', taxRate: 15, subtotal: 100, taxAmount: 15, totalAmount: 115,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 100, vatType: 'standard', amount: 100, taxAmount: 15, taxRate: 15 }] };
    page(<EditRecurringInvoicePage />, 'none');
    await screen.findByDisplayValue('Retainer');
    expect(screen.getByText(/charges VAT, but this company is no longer registered for VAT, so it will not run/)).toBeTruthy();
  });

  it('a no-VAT template of a company now registered shows no type until one is picked; picking zero-rated sends it', async () => {
    template = { ...base, amountsAre: 'exclusive', taxRate: 0, subtotal: 30, taxAmount: 0, totalAmount: 30, lineItems: [{ description: 'Retainer', quantity: 3, unitPrice: 10 }] };
    await open();
    expect(screen.getByText(/will not run until you pick each line's VAT type/)).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'VAT type, line 1' }).textContent).toBe('Choose…');
    await pickOption('VAT type, line 1', /Zero-rated/);
    await submit(/Save Changes/);
    expect((await sentWith('PUT')).lineItems[0]).toMatchObject({ vatType: 'zero_rated' });
  });

  it('sends the version it loaded; a 409 from a newer save is shown in the server\'s words', async () => {
    const MSG = 'This template was changed by someone else. Reload to see the latest version, then make your change again.';
    template = { ...base, version: 4, amountsAre: 'exclusive', taxRate: 15, subtotal: 10, taxAmount: 1.5, totalAmount: 11.5,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 10, vatType: 'standard', amount: 10, taxAmount: 1.5, taxRate: 15 }] };
    const real = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation(async (url, init) => (init?.method === 'PUT'
      ? json({ success: false, error: { code: 'CONFLICT', message: MSG, details: { code: 'RECURRING_INVOICE_EDIT_CONFLICT' } } }, 409) : real(url, init)));
    await open();
    await submit(/Save Changes/);
    expect((await sentWith('PUT') as unknown as { version: number }).version).toBe(4);
    expect(await screen.findByText(MSG)).toBeTruthy();
  });

  it('a saved zero-rated line replaced by an identical NEW line of an exempt customer is sent as the grid shows it: exempt', async () => {
    template = { ...base, clientId: 'c2', amountsAre: 'exclusive', taxRate: 0, subtotal: 100, taxAmount: 0, totalAmount: 100,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 100, vatType: 'zero_rated', amount: 100, taxAmount: 0, taxRate: 0 }] };
    await open();
    fireEvent.click(screen.getByRole('button', { name: /Add line/ }));
    fireEvent.change(screen.getByLabelText('Description, line 2'), { target: { value: 'Retainer' } });
    fireEvent.change(screen.getByLabelText('Unit price, line 2'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove line 1' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'VAT type, line 1' }).textContent).toMatch(/Exempt/));
    await submit(/Save Changes/);
    expect((await sentWith('PUT')).lineItems).toEqual([{ description: 'Retainer', quantity: 1, unitPrice: 100, lineNo: 1, vatType: 'exempt' }]);
  });

  it('a kept template shows no per-line net that would not add up to its stored figures', async () => {
    template = { ...base, amountsAre: 'inclusive', taxRate: 14, subtotal: 100, taxAmount: 14, totalAmount: 114,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 114, vatType: 'standard', amount: 100, taxAmount: 14, taxRate: 14 }] };
    await open();
    const table = screen.getByRole('table', { name: 'Recurring invoice line items' });
    expect(table.textContent?.replace(/\s/g, '')).not.toContain('99.13');
    expect(screen.getByRole('region', { name: 'Invoice totals' }).textContent?.replace(/\s/g, '')).toContain('R114.00');
  });

  it('two saves on one page: the second sends the version the first save returned', async () => {
    template = { ...base, version: 4, amountsAre: 'exclusive', taxRate: 15, subtotal: 10, taxAmount: 1.5, totalAmount: 11.5,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 10, vatType: 'standard', amount: 10, taxAmount: 1.5, taxRate: 15 }] };
    const real = vi.mocked(apiFetch).getMockImplementation()!;
    let next = 5;
    vi.mocked(apiFetch).mockImplementation(async (url, init) => {
      if (init?.method !== 'PUT') return real(url, init);
      template = { ...template, version: next };
      return json({ success: true, data: { updated: true, version: next++ } });
    });
    await open();
    await submit(/Save Changes/);
    await waitFor(() => expect(vi.mocked(apiFetch).mock.calls.filter(([, i]) => i?.method === 'PUT')).toHaveLength(1));
    await submit(/Save Changes/);
    await waitFor(() => expect(vi.mocked(apiFetch).mock.calls.filter(([, i]) => i?.method === 'PUT')).toHaveLength(2));
    const versions = vi.mocked(apiFetch).mock.calls.filter(([, i]) => i?.method === 'PUT').map(([, i]) => (JSON.parse(String(i!.body)) as { version: number }).version);
    expect(versions).toEqual([4, 5]);
  });

  it('a second save that reverts the first is judged against what the first save wrote, and written', async () => {
    template = { ...base, version: 1, amountsAre: null, taxRate: 15, subtotal: 1000, taxAmount: 150, totalAmount: 1150, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] };
    const real = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation(async (url, init) => {
      if (init?.method !== 'PUT') return real(url, init);
      // What the server stores for the first save: the line typed at the new price.
      template = { ...template, version: 2, amountsAre: 'exclusive', subtotal: 900, taxAmount: 135, totalAmount: 1035,
        lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 900, vatType: 'standard', amount: 900, taxAmount: 135, taxRate: 15 }] };
      return json({ success: true, data: { updated: true, version: 2 } });
    });
    await open();
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '900' } });
    await submit(/Save Changes/);
    await waitFor(() => expect((screen.getByLabelText('Unit price, line 1') as HTMLInputElement).value).toBe('900'));
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '1000' } });
    await submit(/Save Changes/);
    await waitFor(() => expect(vi.mocked(apiFetch).mock.calls.filter(([, i]) => i?.method === 'PUT')).toHaveLength(2));
    const second = JSON.parse(String(vi.mocked(apiFetch).mock.calls.filter(([, i]) => i?.method === 'PUT')[1]![1]!.body)) as Sent & { version: number };
    expect(second.version).toBe(2);
    expect(second.lineItems).toEqual([{ description: 'Retainer', quantity: 1, unitPrice: 1000, lineNo: 1, vatType: 'standard' }]);
  });
});

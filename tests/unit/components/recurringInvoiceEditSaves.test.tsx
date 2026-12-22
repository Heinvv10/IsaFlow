/**
 * The recurring invoice edit page across saves (migration 1068's `version`): a save sends the version it is based on and
 * takes the one the server answers; after a save the page re-reads the template, so its next save is compared against
 * what the first one wrote; if that re-read fails, the page shows no load error and compares against what it saved. A
 * No VAT edit sends noVat (never a taxRate). The real page, only the network scripted.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { apiFetch } from '@/lib/apiFetch';
import { CompanyContext } from '@/contexts/CompanyContext';
import EditRecurringInvoicePage from '@/../pages/accounting/recurring-invoices/[id]';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: { id: 'ri-1' }, push: vi.fn(async () => true), replace: vi.fn(), pathname: '/', isReady: true }) }));
vi.mock('@/lib/logger', () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const CUSTOMERS = [{ id: 'c1', name: 'Acme', default_vat_type: null }];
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

type Sent = { amountsAre?: string; taxRate?: number; noVat?: boolean; version?: number; lineItems: Array<Record<string, unknown>> };
const puts = () => vi.mocked(apiFetch).mock.calls.filter(([, i]) => i?.method === 'PUT');
const putBody = (n: number) => JSON.parse(String(puts()[n]![1]!.body)) as Sent;
const page = (vatPeriod = 'bi-monthly') =>
  render(<CompanyContext.Provider value={{ activeCompany: { id: 'co-1', vatPeriod }, loading: false } as never}><EditRecurringInvoicePage /></CompanyContext.Provider>);
const submitButton = () => screen.getByRole('button', { name: /Save Changes/ }) as HTMLButtonElement;
const submit = async () => { await waitFor(() => expect(submitButton().disabled).toBe(false)); fireEvent.click(submitButton()); };
const base = { id: 'ri-1', templateName: 'T', clientId: 'c1', frequency: 'monthly', nextRunDate: '2026-12-01', endDate: null, description: 'Monthly fee' };
const open = async (vatPeriod?: string) => { page(vatPeriod); await screen.findByDisplayValue('Retainer'); };
const json500 = () => new Response('', { status: 500 });

describe('edit recurring invoice: saves', () => {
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
    await submit();
    await waitFor(() => expect(puts()).toHaveLength(1));
    await submit();
    await waitFor(() => expect(puts()).toHaveLength(2));
    const versions = puts().map(([, i]) => (JSON.parse(String(i!.body)) as { version: number }).version);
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
    await submit();
    await waitFor(() => expect((screen.getByLabelText('Unit price, line 1') as HTMLInputElement).value).toBe('900'));
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '1000' } });
    await submit();
    await waitFor(() => expect(puts()).toHaveLength(2));
    const second = putBody(1);
    expect(second.version).toBe(2);
    expect(second.lineItems).toEqual([{ description: 'Retainer', quantity: 1, unitPrice: 1000, lineNo: 1, vatType: 'standard' }]);
  });

  it('a failed re-read after a good save shows no load error, and the next save is compared against what was saved', async () => {
    template = { ...base, version: 1, amountsAre: null, taxRate: 15, subtotal: 1000, taxAmount: 150, totalAmount: 1150, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] };
    const real = vi.mocked(apiFetch).getMockImplementation()!;
    let saved = false;
    vi.mocked(apiFetch).mockImplementation(async (url, init) => {
      if (init?.method === 'PUT') { saved = true; return json({ success: true, data: { updated: true, version: 2 } }); }
      if (saved && String(url).includes('recurring-invoices?id=')) return json500();
      return real(url, init);
    });
    await open();
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '900' } });
    await submit();
    await waitFor(() => expect(puts()).toHaveLength(1));
    await waitFor(() => expect(submitButton().disabled).toBe(false));
    expect(screen.queryByText(/Could not load the recurring invoice/)).toBeNull();
    // Back to the first-loaded R1 000: a change against what was saved (typed at R900), so sent with its type.
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '1000' } });
    await submit();
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(putBody(1)).toMatchObject({ version: 2, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000, lineNo: 1, vatType: 'standard' }] });
  });

  it('a No VAT edit (company read as not registered) sends noVat and no taxRate', async () => {
    template = { ...base, version: 1, amountsAre: null, taxRate: 15, subtotal: 1000, taxAmount: 150, totalAmount: 1150, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] };
    await open('none');
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '900' } });
    await submit();
    await waitFor(() => expect(puts()).toHaveLength(1));
    const b = putBody(0);
    expect(b.noVat).toBe(true);
    expect('taxRate' in b).toBe(false);
    expect(b.lineItems[0]!.vatType).toBeUndefined();
  });
});

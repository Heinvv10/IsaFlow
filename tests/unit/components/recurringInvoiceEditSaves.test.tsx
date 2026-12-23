/**
 * The recurring invoice edit page across saves (migration 1068's `version`): a save sends the version it is based on;
 * the save answers with the template as stored, which is the page's baseline for its next save (lines, mode, figures,
 * version); if that answer cannot be read the page says so and holds Save. The page reads its template by id,
 * case-blind. A No VAT edit sends noVat with the header taxRate 0. The real page, only the network scripted.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { pickOption } from '../helpers/kitPick';
import { apiFetch } from '@/lib/apiFetch';
import { CompanyContext } from '@/contexts/CompanyContext';
import EditRecurringInvoicePage from '@/../pages/accounting/recurring-invoices/[id]';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
let routeId = 'ri-1';
vi.mock('next/router', () => ({ useRouter: () => ({ query: { id: routeId }, push: vi.fn(async () => true), replace: vi.fn(), pathname: '/', isReady: true }) }));
vi.mock('@/lib/logger', () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const CUSTOMERS = [{ id: 'c1', name: 'Acme', default_vat_type: null }];
let template: Record<string, unknown> = {};
beforeEach(() => {
  routeId = 'ri-1';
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
      return json({ success: true, data: { updated: true, version: next++, template } });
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
      return json({ success: true, data: { updated: true, version: 2, template } });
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

  it('the baseline after a save is the template the save answers with (as stored), not what the page sent', async () => {
    template = { ...base, version: 1, amountsAre: 'exclusive', taxRate: 15, subtotal: 10, taxAmount: 1.5, totalAmount: 11.5,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 10, vatType: 'standard', amount: 10, taxAmount: 1.5, taxRate: 15 }] };
    const real = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation(async (url, init) => {
      if (init?.method !== 'PUT') return real(url, init);
      // The stored copy differs from what was sent (the server's own normalising), and a GET would still answer the old one.
      const stored = { ...template, version: 2, subtotal: 15, taxAmount: 2.25, totalAmount: 17.25,
        lineItems: [{ description: 'Retainer (stored)', quantity: 1.5, unitPrice: 10, vatType: 'standard', amount: 15, taxAmount: 2.25, taxRate: 15 }] };
      return json({ success: true, data: { updated: true, version: 2, template: stored } });
    });
    await open();
    fireEvent.change(screen.getByLabelText('Quantity, line 1'), { target: { value: '1.5' } });
    await submit();
    await screen.findByDisplayValue('Retainer (stored)');
    // Untouched since the save: sent in its stored shape and lines, on the answered version.
    await submit();
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(putBody(1)).toMatchObject({ version: 2, amountsAre: 'exclusive', lineItems: [{ description: 'Retainer (stored)', quantity: 1.5, unitPrice: 10, vatType: 'standard' }] });
  });

  it('a kept LEGACY 14% save: the next untouched save is still kept at 14% (sent untyped), on the answered version', async () => {
    template = { ...base, version: 1, amountsAre: null, taxRate: 14, subtotal: 250, taxAmount: 35, totalAmount: 285,
      lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 250 }] };
    const real = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation(async (url, init) => {
      if (init?.method !== 'PUT') return real(url, init);
      template = { ...template, version: Number(template.version) + 1, templateName: (JSON.parse(String(init.body)) as { templateName: string }).templateName };
      return json({ success: true, data: { updated: true, version: template.version, template } });
    });
    await open();
    fireEvent.change(screen.getByDisplayValue('T'), { target: { value: 'Renamed' } });
    await submit();
    await waitFor(() => expect(puts()).toHaveLength(1));
    await submit();
    await waitFor(() => expect(puts()).toHaveLength(2));
    // Kept: the lines go untyped (the server keeps the stored 14% figures), both times.
    const kept = [{ description: 'Retainer', quantity: 1, unitPrice: 250, lineNo: 1 }];
    expect(putBody(0)).toMatchObject({ version: 1 });
    expect(putBody(0).lineItems).toEqual(kept);
    expect(putBody(1)).toMatchObject({ version: 2 });
    expect(putBody(1).lineItems).toEqual(kept);
    expect('taxRate' in putBody(1)).toBe(false);
    expect(screen.getByText(/keeps its stored figures \(total R\s?285\.00\)/)).toBeTruthy();
  });

  it('a save whose answer cannot be read: says to reload the page and holds Save (no save on an unknown version)', async () => {
    template = { ...base, version: 3, amountsAre: null, taxRate: 15, subtotal: 1000, taxAmount: 150, totalAmount: 1150, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] };
    const real = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation(async (url, init) => (init?.method === 'PUT' ? new Response('not json', { status: 200 }) : real(url, init)));
    await open();
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '900' } });
    await submit();
    expect(await screen.findByText('Saved. Reload the page before editing again.')).toBeTruthy();
    expect(submitButton().disabled).toBe(true);
    fireEvent.submit(submitButton().closest('form')!);
    await new Promise((r) => setTimeout(r, 20));
    expect(puts()).toHaveLength(1);
  });

  it('a save answered with no template keeps the answered version, says to reload the page and holds Save', async () => {
    template = { ...base, version: 3, amountsAre: null, taxRate: 15, subtotal: 1000, taxAmount: 150, totalAmount: 1150, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] };
    const real = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation(async (url, init) => (init?.method === 'PUT' ? json({ success: true, data: { updated: true, version: 4, template: null } }) : real(url, init)));
    await open();
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '900' } });
    await submit();
    expect(await screen.findByText('Saved. Reload the page before editing again.')).toBeTruthy();
    expect(submitButton().disabled).toBe(true);
    // The version the next save would be based on (the form carries it as data-version).
    expect(submitButton().closest('form')!.getAttribute('data-version')).toBe('4');
  });

  it.each([[1.5], [1e300], ['4']])('a save answered with no template and version %s (not a whole number): no version kept, Save held', async (v) => {
    template = { ...base, version: 3, amountsAre: null, taxRate: 15, subtotal: 1000, taxAmount: 150, totalAmount: 1150, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] };
    const real = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation(async (url, init) => (init?.method === 'PUT' ? json({ success: true, data: { updated: true, version: v, template: null } }) : real(url, init)));
    await open();
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '900' } });
    await submit();
    expect(await screen.findByText('Saved. Reload the page before editing again.')).toBeTruthy();
    expect(submitButton().disabled).toBe(true);
    expect(submitButton().closest('form')!.getAttribute('data-version')).toBe('');
  });

  describe('a legacy template with a price of more than 2 decimals (1 000 x R1.005)', () => {
    const wide = () => ({ ...base, version: 1, amountsAre: null, taxRate: 15, subtotal: 1105, taxAmount: 165.75, totalAmount: 1270.75,
      lineItems: [{ description: 'Retainer', quantity: 1000, unitPrice: 1.005 }, { description: 'Fee', quantity: 1, unitPrice: 100 }] });
    const AS_SAVED = 'This line has a price with more than 2 decimals and is billed as saved. Changing it needs a price in cents.';
    const IN_CENTS = /^Line 1: use a price in cents \(2 decimals\), or a larger quantity unit/;
    /** Each line's own total, as the grid shows it. */
    const totals = () => screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell').at(-2)!.textContent!.replace(/^Total/, '').replace(/\s/g, ' '));

    it('shows the price as entered and the line at what it bills, as loaded and once another line changed; Save sends 1.005', async () => {
      template = wide();
      await open();
      const price = () => (screen.getByLabelText('Unit price, line 1') as HTMLInputElement).value;
      expect([price(), totals()]).toEqual(['1.005', ['R 1 005.00', 'R 100.00']]);
      expect(screen.getByLabelText('Description, line 1').getAttribute('aria-describedby')).toBe(screen.getByText(AS_SAVED).id);
      expect(screen.queryByText(/^Saved total/)).toBeNull();
      fireEvent.change(screen.getByLabelText('Unit price, line 2'), { target: { value: '200' } });
      await waitFor(() => expect(totals()).toEqual(['R 1 005.00', 'R 200.00']));
      expect(price()).toBe('1.005');
      expect(screen.getByText(AS_SAVED)).toBeTruthy();
      expect(screen.getByText(/^Saved total R\s1\s270\.75; these lines come to R\s1\s385\.75\./)).toBeTruthy();
      await submit();
      await waitFor(() => expect(puts()).toHaveLength(1));
      expect(putBody(0).lineItems).toMatchObject([{ quantity: 1000, unitPrice: 1.005, vatType: 'standard' }, { unitPrice: 200, vatType: 'standard' }]);
    });

    it('its quantity changed: it asks for a price in cents, under the line and on Save, which sends nothing; a price in cents saves', async () => {
      template = wide();
      await open();
      const price = screen.getByLabelText('Unit price, line 1');
      fireEvent.change(screen.getByLabelText('Quantity, line 1'), { target: { value: '900' } });
      expect(await screen.findByText(IN_CENTS)).toBeTruthy();
      expect(screen.queryByText(AS_SAVED)).toBeNull();
      await submit();
      await waitFor(() => expect(screen.getAllByText(IN_CENTS)).toHaveLength(2));
      expect(puts()).toHaveLength(0);
      fireEvent.change(price, { target: { value: '1.01' } });
      await submit();
      await waitFor(() => expect(puts()).toHaveLength(1));
      expect(putBody(0).lineItems[0]).toMatchObject({ quantity: 900, unitPrice: 1.01 });
    });

    it('"Amounts are" cannot change until its price is in cents: the sentence says so, prices and mode stay', async () => {
      template = wide();
      await open();
      await pickOption('Amounts are', /Including VAT/);
      expect(await screen.findByText(/^Line 1 has a quantity or price with more than 2 decimals\. Enter it again with 2 decimals/)).toBeTruthy();
      expect((screen.getByLabelText('Unit price, line 2') as HTMLInputElement).value).toBe('100');
      fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '1' } });
      await waitFor(() => expect(screen.queryByText(/^Line 1 has a quantity or price/)).toBeNull());
      await pickOption('Amounts are', /Including VAT/);
      await waitFor(() => expect((screen.getByLabelText('Unit price, line 2') as HTMLInputElement).value).toBe('115'));
    });

    it('a name-only save is sent as stored (kept: the 1.005 line untouched)', async () => {
      template = wide();
      await open();
      fireEvent.change(screen.getByDisplayValue('T'), { target: { value: 'Renamed' } });
      await submit();
      await waitFor(() => expect(puts()).toHaveLength(1));
      expect(putBody(0).lineItems).toEqual([{ description: 'Retainer', quantity: 1000, unitPrice: 1.005, lineNo: 1 }, { description: 'Fee', quantity: 1, unitPrice: 100, lineNo: 2 }]);
    });
  });

  it('a line saved at 0.001 x R1 000 does not hold a name-only save; its price changed, it asks for a quantity of 2 decimals and Save sends nothing', async () => {
    template = { ...base, version: 1, amountsAre: null, taxRate: 15, subtotal: 1, taxAmount: 0.15, totalAmount: 1.15, lineItems: [{ description: 'Retainer', quantity: 0.001, unitPrice: 1000 }] };
    await open();
    const quantity = screen.getByLabelText('Quantity, line 1') as HTMLInputElement;
    expect([quantity.value, quantity.validity.valid]).toEqual(['0.001', true]);
    expect(screen.getByText('This line has a quantity with more than 2 decimals and is billed as saved. Changing it needs a quantity with 2 decimals.')).toBeTruthy();
    fireEvent.change(screen.getByDisplayValue('T'), { target: { value: 'Renamed' } });
    await submit();
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(putBody(0).lineItems).toEqual([{ description: 'Retainer', quantity: 0.001, unitPrice: 1000, lineNo: 1 }]);
    cleanup();
    vi.mocked(apiFetch).mockClear();
    await open();
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '2000' } });
    await submit();
    await waitFor(() => expect(screen.getAllByText('Line 1: use a quantity with at most 2 decimals.')).toHaveLength(2));
    expect(puts()).toHaveLength(0);
    // A quantity typed in keeps the 0.01 least.
    fireEvent.change(screen.getByLabelText('Quantity, line 1'), { target: { value: '0.00' } });
    expect((screen.getByLabelText('Quantity, line 1') as HTMLInputElement).validity.valid).toBe(false);
  });

  it('an upper-case id in the address still finds the template (ids compare case-blind)', async () => {
    routeId = 'RI-1';
    template = { ...base, version: 1, amountsAre: null, taxRate: 15, subtotal: 1000, taxAmount: 150, totalAmount: 1150, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] };
    await open();
    expect(screen.queryByText('Recurring invoice not found')).toBeNull();
    expect(vi.mocked(apiFetch).mock.calls.some(([u]) => String(u).includes('recurring-invoices?id=RI-1'))).toBe(true);
  });

  it('a No VAT edit (company read as not registered) sends noVat and the header taxRate 0', async () => {
    template = { ...base, version: 1, amountsAre: null, taxRate: 15, subtotal: 1000, taxAmount: 150, totalAmount: 1150, lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 1000 }] };
    await open('none');
    fireEvent.change(screen.getByLabelText('Unit price, line 1'), { target: { value: '900' } });
    await submit();
    await waitFor(() => expect(puts()).toHaveLength(1));
    const b = putBody(0);
    expect(b.noVat).toBe(true);
    // 0, not absent: a build from before per-line VAT (a switch-over, a rollback) would price an absent rate at 15%.
    expect(b.taxRate).toBe(0);
    expect(b.lineItems[0]!.vatType).toBeUndefined();
  });
});

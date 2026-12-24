/**
 * The new supplier credit note says what it is for before saving: a bill, or else an account, with the bills posting will lower.
 * It sends what it showed, and shows the list again when the server says the bills have changed.
 */
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const router = vi.hoisted(() => ({ query: {} as Record<string, string>, push: vi.fn(async () => true) }));
vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();
vi.mock('next/router', () => ({ useRouter: () => router }));
vi.mock('@/components/layout/AppLayout', () => ({
  AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/components/accounting/supplier-invoices/SupplierSelect', () => ({
  SupplierSelect: ({ onChange }: { onChange: (id: string) => void }) => (
    <button type="button" onClick={() => onChange('sup-1')}>pick-supplier</button>
  ),
}));
vi.mock('@/components/ui', async (orig) => ({
  ...(await orig<object>()),
  AccountPicker: ({ onChange }: { onChange: (id: string) => void }) => (
    <button type="button" onClick={() => onChange('acc-1')}>pick-account</button>
  ),
}));

import { apiFetch } from '@/lib/apiFetch';
import NewSupplierCreditNotePage from '../../../pages/accounting/supplier-credit-notes/new';

const fetchMock = apiFetch as unknown as ReturnType<typeof vi.fn>;
const bills = [{ id: 'bill-1', invoiceNumber: 'INV-1', status: 'paid', totalAmount: 500, outstanding: 0 }];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
let previews: string[] = [];
let posted: Record<string, unknown>[] = [];
let keys: string[] = [];
let openingBalance = false;
let billLeft: { net: number; vat: number } | null = null;
let billVat: string | null = null;
let inactiveAccount: string | null = null;
let shownVat: number | null = null;
let posting: { accountCode: string; accountName: string; debit: number; credit: number }[] | null = null;
let answer = () => json(201, { success: true, data: { id: 'cn-1' } });

beforeEach(() => {
  router.query = {};
  openingBalance = false;
  billLeft = null;
  billVat = null;
  inactiveAccount = null;
  shownVat = null;
  posting = null;
  previews = [];
  posted = [];
  keys = [];
  answer = () => json(201, { success: true, data: { id: 'cn-1' } });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') { keys.push((init.headers as Record<string, string>)['Idempotency-Key']!); posted.push(JSON.parse(String(init.body)) as Record<string, unknown>); return answer(); }
    previews.push(url);
    if (url.includes('autoApply=none')) return json(200, { success: true, data: { bills, billRefusal: null, openingBalance, remainder: 100, application: [] } });
    const named = url.includes('billId=bill-1');
    return json(200, { success: true, data: {
      bills, billRefusal: null, openingBalance, billLeft: named ? billLeft : null, billVat: named ? billVat : null, posting: named ? posting : null, journalFingerprint: posting ? 'shown-journal' : null, inactiveAccount, vat: shownVat,
      overBill: billLeft && Number(new URL(url, 'http://x').searchParams.get('net')) > billLeft.net ? 'This bill can still take R 60.00 excluding VAT.' : null, remainder: named ? 100 : 0,
      application: named ? [] : [{ invoiceId: 'bill-2', invoiceNumber: 'INV-2', amount: 100 }],
    } });
  });
});

const fill = () => {
  fireEvent.change(screen.getByPlaceholderText('Item description'), { target: { value: 'Returned goods' } });
  fireEvent.change(screen.getByLabelText('Line 1 unit price'), { target: { value: '100' } });
};
const press = (name: RegExp) => {
  const button = screen.getByRole('button', { name });
  button.addEventListener('click', (e) => e.preventDefault(), { once: true });
  fireEvent.click(button);
  fireEvent.submit(document.querySelector('form')!);
};

describe('new supplier credit note: what it is for', () => {
  it('without a bill, names the bills posting will lower, requires an account, and sends what it showed', async () => {
    render(<NewSupplierCreditNotePage />);
    fireEvent.click(screen.getByText('pick-supplier'));
    fill();
    expect(await screen.findByText(/INV-2 by/)).toBeDefined();
    press(/post credit note/i);
    expect(await screen.findByText('Choose the bill being credited, or the account to credit')).toBeDefined();
    expect(posted).toHaveLength(0);
    fireEvent.click(screen.getByText('pick-account'));
    expect(await screen.findByText(/INV-2 by/)).toBeDefined(); // read again for the chosen account
    press(/post credit note/i);
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ glAccountId: 'acc-1', expectedApplication: [{ invoiceId: 'bill-2', amount: 100 }] });
    expect(posted[0]).not.toHaveProperty('supplierInvoiceId');
  });

  it('arrives from a bill with it chosen, says the rest stays on account, and sends the bill and no account', async () => {
    router.query = { supplierId: 'sup-1', billId: 'bill-1' };
    render(<NewSupplierCreditNotePage />);
    fill();
    expect(await screen.findByText(/stay as a credit on the supplier/)).toBeDefined();
    expect(screen.queryByText('pick-account')).toBeNull();
    press(/post credit note/i);
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ supplierInvoiceId: 'bill-1', expectedApplication: [] });
    expect(posted[0]).not.toHaveProperty('glAccountId');
  });

  it('reads the list again when the server says the open bills changed', async () => {
    answer = () => json(409, { success: false, error: { code: 'CONFLICT', message: 'The open bills have changed, look again. Nothing was posted.', details: { reason: 'OPEN_BILLS_CHANGED' } } });
    render(<NewSupplierCreditNotePage />);
    fireEvent.click(screen.getByText('pick-supplier'));
    fireEvent.click(screen.getByText('pick-account'));
    fill();
    await screen.findByText(/INV-2 by/);
    const before = previews.length;
    press(/post credit note/i);
    expect(await screen.findByText(/open bills have changed/)).toBeDefined();
    await waitFor(() => expect(previews.length).toBeGreaterThan(before));
  });
  it('an opening balance: says what to use, and the account and VAT type are chosen by the person', async () => {
    openingBalance = true;
    router.query = { supplierId: 'sup-1', billId: 'bill-1' };
    render(<NewSupplierCreditNotePage />);
    expect(await screen.findByText(/This bill came in as an opening balance/)).toBeDefined();
    fill();
    const vat = screen.getByLabelText('Line 1 VAT type') as HTMLSelectElement;
    await waitFor(() => expect(vat.value).toBe(''));
    press(/save as draft/i);
    expect(await screen.findByText('Choose the account to credit')).toBeDefined();
    fireEvent.click(screen.getByText('pick-account'));
    press(/save as draft/i);
    expect(await screen.findByText('Choose the VAT type on every line')).toBeDefined();
    expect(posted).toHaveLength(0);
    fireEvent.change(vat, { target: { value: 'standard' } });
    press(/save as draft/i);
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ supplierInvoiceId: 'bill-1', glAccountId: 'acc-1', lineItems: [{ vatType: 'standard' }] });
  });

  it('keep on account: the old list is cleared, the limit is said, and the choice is sent', async () => {
    render(<NewSupplierCreditNotePage />);
    fireEvent.click(screen.getByText('pick-supplier'));
    fireEvent.click(screen.getByText('pick-account'));
    fill();
    expect(await screen.findByText(/INV-2 by/)).toBeDefined();
    expect(screen.getByText('You cannot yet apply it to a later bill on this page.')).toBeDefined();
    fireEvent.click(screen.getByLabelText(/Keep on the supplier/));
    expect(screen.queryByText(/INV-2 by/)).toBeNull();
    expect(await screen.findByText(/will lower no bill/)).toBeDefined();
    press(/post credit note/i);
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ autoApply: 'none', expectedApplication: [] });
  });

  it('keep on account is for posting now only: no draft, and a post held for approval says the choice was not saved', async () => {
    answer = () => json(409, { success: false, error: { code: 'CONFLICT', message: 'Needs owner approval.', details: { reason: 'APPROVAL_REQUIRED', creditNoteId: 'cn-9' } } });
    render(<NewSupplierCreditNotePage />);
    fireEvent.click(screen.getByText('pick-supplier'));
    fireEvent.click(screen.getByText('pick-account'));
    fill();
    await screen.findByText(/INV-2 by/);
    fireEvent.click(screen.getByLabelText(/Keep on the supplier/));
    expect((screen.getByRole('button', { name: /save as draft/i }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(document.querySelector('form')!);
    expect(await screen.findByText(/A draft cannot keep the credit on account/)).toBeDefined();
    expect(posted).toHaveLength(0);
    await screen.findByText(/will lower no bill/);
    press(/post credit note/i);
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/accounting/supplier-credit-notes/cn-9?keepNotSaved=1'));
  });

  it('more than is left of the bill: says so, asks for the account of the rest and sends it', async () => {
    billLeft = { net: 60, vat: 9 };
    router.query = { supplierId: 'sup-1', billId: 'bill-1' };
    render(<NewSupplierCreditNotePage />);
    fill();
    expect(await screen.findByText(/This bill can still take R 60.00/)).toBeDefined();
    press(/post credit note/i);
    expect(await screen.findByText('Choose the account for the rest, or lower the amounts')).toBeDefined();
    expect(posted).toHaveLength(0);
    fireEvent.click(screen.getByText('pick-account'));
    expect(await screen.findByText(/stay as a credit on the supplier/)).toBeDefined(); // read again for the chosen account
    press(/post credit note/i);
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ supplierInvoiceId: 'bill-1', glAccountId: 'acc-1' });
  });

  it('No VAT is offered for an opening balance bill only', async () => {
    openingBalance = true;
    router.query = { supplierId: 'sup-1', billId: 'bill-1' };
    render(<NewSupplierCreditNotePage />);
    await screen.findByText(/This bill came in as an opening balance/);
    expect(screen.getByRole('option', { name: 'No VAT' })).toBeDefined();
  });

  it('an ordinary bill offers no No VAT', async () => {
    router.query = { supplierId: 'sup-1', billId: 'bill-1' };
    render(<NewSupplierCreditNotePage />);
    fill();
    await screen.findByText(/stay as a credit on the supplier/);
    expect(screen.queryByRole('option', { name: 'No VAT' })).toBeNull();
  });

  it('says so when the note takes the bill\'s last cent of VAT instead of the lines\' figure', async () => {
    router.query = { supplierId: 'sup-1', billId: 'bill-1' };
    shownVat = 4.99;
    render(<NewSupplierCreditNotePage />);
    await screen.findByLabelText(/Bill being credited/);
    fill();
    expect(await screen.findByText(/VAT on this credit note is R\s?4[.,]99, what is left of the bill/)).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('lines=1'))).toBe(true);
  });

  it('takes the VAT type from the chosen bill, not standard by default', async () => {
    billVat = 'zero_rated';
    router.query = { supplierId: 'sup-1', billId: 'bill-1' };
    render(<NewSupplierCreditNotePage />);
    await waitFor(() => expect((screen.getByLabelText('Line 1 VAT type') as HTMLSelectElement).value).toBe('zero_rated'));
  });

  it('shows the journal posting will write, says it is divided in proportion, and asks the server with the figures', async () => {
    posting = [{ accountCode: '5010', accountName: 'Cost of sales', debit: 0, credit: 100 }];
    router.query = { supplierId: 'sup-1', billId: 'bill-1' };
    render(<NewSupplierCreditNotePage />);
    fill();
    expect(await screen.findByText('5010 Cost of sales')).toBeDefined();
    expect(screen.getByText(/divided over the bill.s accounts in proportion/)).toBeDefined();
    expect(previews.some((u) => u.includes('net=100.00') && u.includes('vat=15.00'))).toBe(true);
  });

  it('sent again it carries the same Idempotency-Key; changed, another', async () => {
    answer = () => json(500, { success: false, error: { code: 'INTERNAL', message: 'The answer was lost.' } });
    router.query = { supplierId: 'sup-1', billId: 'bill-1' };
    render(<NewSupplierCreditNotePage />);
    fill();
    await screen.findByText(/stay as a credit on the supplier/);
    press(/post credit note/i);
    await waitFor(() => expect(posted).toHaveLength(1));
    await screen.findByText('The answer was lost.');
    press(/post credit note/i);
    await waitFor(() => expect(posted).toHaveLength(2));
    fireEvent.change(screen.getByLabelText('Line 1 unit price'), { target: { value: '90' } });
    await screen.findByText(/stay as a credit on the supplier/);
    press(/post credit note/i);
    await waitFor(() => expect(posted).toHaveLength(3));
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect([keys[1] === keys[0], keys[2] === keys[0]]).toEqual([true, false]);
  });

  it('the preview and the save carry the same account: none once the amount fits the bill again, and the shown journal', async () => {
    billLeft = { net: 60, vat: 0 };
    posting = [{ accountCode: '5010', accountName: 'Cost of sales', debit: 0, credit: 50 }];
    router.query = { supplierId: 'sup-1', billId: 'bill-1' };
    render(<NewSupplierCreditNotePage />);
    fill();
    fireEvent.click(await screen.findByText('pick-account'));
    await waitFor(() => expect(previews.at(-1)).toContain('glAccountId=acc-1'));
    fireEvent.change(screen.getByLabelText('Line 1 unit price'), { target: { value: '50' } });
    await waitFor(() => expect(previews.at(-1)).toContain('net=50.00'));
    await waitFor(() => expect(previews.at(-1)).toContain('glAccountId=&'));
    await screen.findByText(/stay as a credit on the supplier/);
    press(/post credit note/i);
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).not.toHaveProperty('glAccountId');
    expect(posted[0]).toMatchObject({ journalFingerprint: 'shown-journal' });
  });

  it('asks for an account when one the bill was booked to is inactive', async () => {
    inactiveAccount = '5998 Old freight';
    router.query = { supplierId: 'sup-1', billId: 'bill-1' };
    render(<NewSupplierCreditNotePage />);
    expect(await screen.findByText(/is inactive now/)).toBeDefined();
    expect(screen.getByText('pick-account')).toBeDefined();
  });

  it('a new line takes the bill\'s VAT type', async () => {
    billVat = 'exempt';
    router.query = { supplierId: 'sup-1', billId: 'bill-1' };
    render(<NewSupplierCreditNotePage />);
    await waitFor(() => expect((screen.getByLabelText('Line 1 VAT type') as HTMLSelectElement).value).toBe('exempt'));
    fireEvent.click(screen.getByRole('button', { name: /add/i }));
    expect((screen.getByLabelText('Line 2 VAT type') as HTMLSelectElement).value).toBe('exempt');
  });
});

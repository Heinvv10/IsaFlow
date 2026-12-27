/**
 * #1659: a posted bill has no Edit, so the detail page says why and what corrects it, with a link where a
 * correction is entered. Rendered through the real page, so the wiring (status, amountPaid) is tested too.
 */
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();
const role = vi.hoisted(() => ({ value: 'owner' }));
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ companyRole: role.value }) }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: { invoiceId: 'inv-1' } }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/accounting/ap/ThreeWayMatchPanel', () => ({ ThreeWayMatchPanel: () => null }));
vi.mock('@/modules/accounting/documents', () => ({ AccountingDocumentPanel: () => null }));
vi.mock('@/components/accounting/comments/CommentsPanel', () => ({ CommentsPanel: () => null }));

import { apiFetch } from '@/lib/apiFetch';
import { formatMoney } from '@/lib/money/formatMoney';
import SupplierInvoiceDetailPage from '../../../pages/accounting/supplier-invoices/[invoiceId]';

const fetchMock = apiFetch as unknown as ReturnType<typeof vi.fn>;
const bill = (over: Record<string, unknown>) => ({
  id: 'inv-1', invoiceNumber: 'INV-001', supplierName: 'Acme Supplies', supplierId: 'sup-1',
  status: 'draft', invoiceDate: '2026-03-01', dueDate: '2026-03-31', paymentTerms: '30 days',
  subtotal: 1000, taxAmount: 150, taxRate: 15, totalAmount: 1150, amountPaid: 0, balance: 1150, notes: '', items: [],
  ...over,
});
const ok = (data: unknown) => ({ ok: true, json: () => Promise.resolve({ data }) });

async function renderWith(over: Record<string, unknown>) {
  fetchMock.mockResolvedValue(ok(bill(over)));
  render(<SupplierInvoiceDetailPage />);
  await screen.findByText('INV-001', { selector: 'h1' });
}

describe('supplier invoice detail: a posted bill explains why it cannot be edited (#1659)', () => {
  beforeEach(() => { fetchMock.mockReset(); role.value = 'owner'; });
  afterEach(() => { cleanup(); });

  const ITEMS = [
    'If the bill is too high, ask your accountant',
    'If it is too low, an additional bill for the difference, under its own invoice number (New supplier invoice)',
    'If the total is right but the account or cost centre is wrong, a correcting journal by your accountant, not on the supplier control account',
  ];
  const noteEl = () => screen.getByRole('note', { name: 'Why this invoice cannot be edited' });
  const itemTexts = () => within(noteEl()).getAllByRole('listitem').map((li) => li.textContent);

  it('a part-paid bill: status, amount paid, the corrections and the one link; no Edit, no cancel', async () => {
    await renderWith({ status: 'partially_paid', amountPaid: 400, balance: 750 });
    expect(noteEl().textContent).toContain(
      `Supplier invoice INV-001 is partially paid with ${formatMoney(400)} paid, so it cannot be edited. `
      + 'The bill and its payments stay as they are. To correct it:');
    expect(noteEl().textContent).toContain('An additional bill takes effect once it is approved.');
    expect(noteEl().textContent).not.toMatch(/cancel the bill|unapply/i);
    expect(itemTexts()).toEqual(ITEMS);
    expect(within(noteEl()).getAllByRole('link').map((a) => a.getAttribute('href')))
      .toEqual(['/accounting/supplier-invoices/new']);
    expect(screen.queryByText('Edit')).toBeNull();
  });

  it.each([['paid', 1150], ['approved', 0]])('a %s bill shows the same corrections', async (status, amountPaid) => {
    await renderWith({ status, amountPaid });
    expect(noteEl().textContent).toContain(`is ${status} with ${formatMoney(amountPaid)} paid`);
    expect(itemTexts()).toEqual(ITEMS);
  });

  it('a viewer is told the same, with no links to pages they cannot use', async () => {
    role.value = 'viewer';
    await renderWith({ status: 'paid', amountPaid: 1150 });
    expect(within(noteEl()).queryAllByRole('link')).toHaveLength(0);
    expect(noteEl().textContent).toContain('To correct it:');
  });

  it('a bill whose currency cannot be written is offered no additional bill and no link', async () => {
    await renderWith({ status: 'approved', noAdditionalBill: true });
    expect(itemTexts()).toEqual(['If the total is wrong, ask your accountant', ITEMS[2]]);
    expect(within(noteEl()).queryAllByRole('link')).toHaveLength(0);
    expect(noteEl().textContent).not.toMatch(/additional bill/i);
  });

  it('a draft keeps its Edit and shows no notice', async () => {
    await renderWith({ status: 'draft' });
    expect(screen.getByText('Edit')).toBeDefined();
    expect(screen.queryByRole('note', { name: 'Why this invoice cannot be edited' })).toBeNull();
  });
});

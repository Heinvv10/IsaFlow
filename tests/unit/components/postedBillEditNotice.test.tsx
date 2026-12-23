/**
 * #1659: a posted bill has no Edit, so the detail page says why and gives the steps that change it, with a
 * link where each step is done. Rendered through the real page, so the wiring (status, amountPaid) is tested too.
 */
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ companyRole: 'owner' }) }));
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
  beforeEach(() => { fetchMock.mockReset(); });
  afterEach(() => { cleanup(); });

  it('a part-paid bill: status, amount paid, and the four steps with their links; no Edit', async () => {
    await renderWith({ status: 'partially_paid', amountPaid: 400, balance: 750 });
    const note = screen.getByRole('note', { name: 'Why this invoice cannot be edited' });
    expect(note.textContent).toContain(
      `Supplier invoice INV-001 is partially paid with ${formatMoney(400)} paid, so it cannot be edited. To change it:`);
    const items = within(note).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual([
      'Unapply the payments and credit notes applied to it (Supplier payments: open the payment, then Unapply)',
      'Cancel the bill (More > Cancel Invoice on this page, once nothing is applied to it)',
      'Re-enter it as a new bill with the corrected figures (New supplier invoice)',
      'Apply the payments and credit notes to the new bill (Allocate payments)',
    ]);
    const hrefs = within(note).getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['/accounting/supplier-payments', '/accounting/supplier-invoices/new', '/accounting/supplier-allocations']);
    expect(screen.queryByText('Edit')).toBeNull();
  });

  it('a paid bill shows the notice too', async () => {
    await renderWith({ status: 'paid', amountPaid: 1150, balance: 0 });
    expect(screen.getByRole('note', { name: 'Why this invoice cannot be edited' }).textContent)
      .toContain(`is paid with ${formatMoney(1150)} paid`);
  });

  it('an approved bill with nothing applied: cancel and re-enter only', async () => {
    await renderWith({ status: 'approved', amountPaid: 0 });
    const note = screen.getByRole('note', { name: 'Why this invoice cannot be edited' });
    expect(note.textContent).toContain(`is approved with ${formatMoney(0)} paid`);
    expect(within(note).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Cancel the bill (More > Cancel Invoice on this page)',
      'Re-enter it as a new bill with the corrected figures (New supplier invoice)',
    ]);
  });

  it('a draft keeps its Edit and shows no notice', async () => {
    await renderWith({ status: 'draft' });
    expect(screen.getByText('Edit')).toBeDefined();
    expect(screen.queryByRole('note', { name: 'Why this invoice cannot be edited' })).toBeNull();
  });
});

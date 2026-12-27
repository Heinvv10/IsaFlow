/**
 * #1657: from a bank line, a click opens the line drawer and shows the invoices its payment paid, each with CC1 / CC2 /
 * BU and an Open link to the invoice in a new tab. The table, drawer and open/close state are the page's own.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('@/components/accounting/comments/CommentsPanel', () => ({ CommentsPanel: () => null }));

import { apiFetch } from '@/lib/apiFetch';
import { BankTxListFrame } from '@/components/accounting/bank-transactions/BankTxListFrame';
import { BankLineDrawerBody } from '@/components/accounting/bank-transactions/BankLineDrawerBody';
import { useBankLineDetail } from '@/components/accounting/bank-transactions/useBankLineDetail';
import { BankTxTable, type BankTx } from '@/components/accounting/BankTxTable';
import { SupplierInvoiceSummary } from '@/components/invoices/SupplierInvoiceSummary';
import { formatMoney } from '@/lib/money/formatMoney';

useApiJsonOverMock();
/** As the DOM matcher normalises it: formatMoney's no-break spaces read as spaces. */
const rand = (n: number) => formatMoney(n).replace(/\s/g, ' ');
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const ok = (data: unknown) => json({ success: true, data });

const PAID: BankTx = { id: 'tx-paid', transactionDate: '2026-11-02', description: 'PAYMENT SUPPLIER A', amount: -1500, status: 'allocated' };
const RECEIPT: BankTx = { id: 'tx-in', transactionDate: '2026-11-02', description: 'CUSTOMER A EFT', amount: 2500, status: 'allocated' };

const invoice = (over: Record<string, unknown>) => ({
  type: 'supplier_invoice', id: 'b1', number: 'SIV-1', partyName: 'Supplier A', invoiceDate: '2026-10-20', currency: 'ZAR',
  total: 1000, applied: 1000, outstanding: 0, paymentNumbers: ['SP-1'], linesExclVat: true,
  lines: [{ id: 'l1', description: 'Trenching', amount: 900, dimensions: { cc1: 'C1 North', cc2: 'P7 Rollout', bu: 'BU1 Region', costCentre: null } }],
  ...over,
});
const BY_LINE: Record<string, unknown> = {
  'tx-paid': { lineAmount: -1500, truncated: false, invoices: [invoice({}), invoice({ id: 'b2', number: 'SIV-2', total: 800, applied: 500, outstanding: 300,
    lines: [{ id: 'l2', description: 'Poles', amount: 500, dimensions: { cc1: null, cc2: null, bu: null, costCentre: 'OLD Legacy pick' } }] })] },
  'tx-in': { lineAmount: 2500, truncated: false, invoices: [invoice({ type: 'customer_invoice', id: 'i1', number: 'INV-1', partyName: 'Customer A',
    total: 2300, applied: 2300, paymentNumbers: ['CP-1'], lines: [] })] },
};
let answer: (id: string) => Response;
beforeEach(() => {
  answer = (id) => ok(BY_LINE[id]);
  vi.mocked(apiFetch).mockReset();
  vi.mocked(apiFetch).mockImplementation(async (url) => {
    const u = new URL(String(url), 'http://x');
    if (u.pathname === '/api/accounting/bank-line-invoices') return answer(u.searchParams.get('id')!);
    return ok([]);
  });
});
afterEach(cleanup);
const asked = () => vi.mocked(apiFetch).mock.calls.map(([u]) => String(u)).filter((u) => u.includes('bank-line-invoices'));

function Grid({ rows }: { rows: BankTx[] }) {
  const { detailTx, openDetail, closeDetail } = useBankLineDetail(rows);
  return (
    <BankTxListFrame relinkFailed={false} aiPolling={0} isLoading={false} error="" empty={false} pastEnd={false} tab="reviewed"
      detailTx={detailTx} onDetailClose={closeDetail}>
      <BankTxTable transactions={rows} glAccounts={[]} suppliers={[]} customers={[]} transferTargets={[]} cc1Options={[]} cc2Options={[]} buOptions={[]}
        selectedIds={new Set()} rowSelections={{}} allSelected={false} tab="reviewed" onToggleSelect={vi.fn()} onSelectAll={vi.fn()}
        onRowTypeChange={vi.fn()} onRowEntityChange={vi.fn()} onRowVatChange={vi.fn()} onRowDimensionChange={vi.fn()} onAccept={vi.fn()}
        onExclude={vi.fn()} onUnmatch={vi.fn()} onSplit={vi.fn()} onOpenDetails={openDetail} />
    </BankTxListFrame>
  );
}
const openLine = async (name: RegExp) => {
  fireEvent.click(screen.getByRole('button', { name }));
  return screen.findByRole('region', { name: 'Linked invoices' });
};

describe('bank line quick view', () => {
  it('a click on a line opens ITS invoices, with CC1, CC2, BU and an Open link in a new tab', async () => {
    render(<Grid rows={[RECEIPT, PAID]} />);
    expect(asked()).toEqual([]);
    const view = await openLine(/^Details, .*PAYMENT SUPPLIER A/);
    expect(await within(view).findByText('SIV-1')).toBeTruthy();
    expect(asked()).toEqual(['/api/accounting/bank-line-invoices?id=tx-paid']);
    expect(within(view).queryByText('INV-1')).toBeNull();
    expect(within(view).getByText('CC1: C1 North · CC2: P7 Rollout · BU: BU1 Region')).toBeTruthy();
    expect(within(view).getByText('CC1: — · CC2: — · BU: — · Cost centre: OLD Legacy pick')).toBeTruthy();
    expect(within(view).getByRole('heading', { name: 'Bills this payment paid' })).toBeTruthy();
    const open = within(view).getByRole('link', { name: 'Open SIV-1 in a new tab' });
    expect(open.getAttribute('href')).toBe('/accounting/supplier-invoices/b1');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toContain('noopener');
    expect(within(view).getByText(`Paid ${rand(500)} of ${rand(800)} · ${rand(300)} still open · via SP-1`)).toBeTruthy();
    // A line's amount is before VAT and says so: the bill's total beside it is with VAT.
    expect(within(view).getByText(rand(900), { exact: false }).textContent?.replace(/\s/g, ' ')).toBe(`${rand(900)} excl. VAT`);
    // The line is fully applied: nothing is left over.
    expect(within(view).queryByText(/not matched to an invoice/)).toBeNull();
  });

  it('says nothing about VAT on a line where the bill does not prove it', async () => {
    answer = () => ok({ lineAmount: -1000, truncated: false, invoices: [invoice({ linesExclVat: false })] });
    render(<BankLineDrawerBody tx={PAID} />);
    const view = await screen.findByRole('region', { name: 'Linked invoices' });
    expect((await within(view).findByText('Trenching')).parentElement!.textContent?.replace(/\s/g, ' ')).toBe(`Trenching${rand(900)}`);
    expect(within(view).queryByText(/excl\. VAT/)).toBeNull();
  });

  it('a received payment lists the invoices it was matched to, and what is left over', async () => {
    render(<Grid rows={[RECEIPT, PAID]} />);
    const view = await openLine(/^Details, .*CUSTOMER A EFT/);
    expect(await within(view).findByRole('link', { name: 'Open INV-1 in a new tab' })).toBeTruthy();
    expect(within(view).getByRole('link', { name: 'Open INV-1 in a new tab' }).getAttribute('href')).toBe('/accounting/customer-invoices/i1');
    expect(within(view).getByRole('heading', { name: 'Invoices this receipt paid' })).toBeTruthy();
    expect(within(view).getByText(`1 invoice, ${rand(2300)} applied`)).toBeTruthy();
    expect(within(view).getByText(`${rand(200)} of this line is not matched to an invoice.`)).toBeTruthy();
  });

  it('a payment of exactly 200 bills shows their total; a cut list shows none', async () => {
    const invoices = Array.from({ length: 200 }, (_, n) => invoice({ id: `b${n}`, number: `M-${n}`, total: 1, applied: 1, lines: [] }));
    answer = () => ok({ lineAmount: -200, truncated: false, invoices });
    render(<BankLineDrawerBody tx={{ ...PAID, amount: -200 }} />);
    expect(await screen.findByText(`200 bills, ${rand(200)} applied`)).toBeTruthy();
    expect(screen.queryByText(/not matched to an invoice|Only the first/)).toBeNull();
    cleanup();
    answer = () => ok({ lineAmount: -201, truncated: true, invoices });
    render(<BankLineDrawerBody tx={{ ...PAID, amount: -201 }} />);
    expect(await screen.findByText('Only the first 200 are listed.')).toBeTruthy();
    expect(screen.queryByText(/200 bills/)).toBeNull();
  });

  it('says so when the payment is matched to no invoice', async () => {
    answer = () => ok({ lineAmount: 2500, truncated: false, invoices: [] });
    render(<BankLineDrawerBody tx={RECEIPT} />);
    expect(await screen.findByText('No invoice is matched to this receipt.')).toBeTruthy();
  });

  it('a failed read says so, and is not "no invoice"', async () => {
    answer = () => json({ success: false, error: { code: 'E', message: 'Invoices are unavailable' } }, 500);
    render(<BankLineDrawerBody tx={RECEIPT} />);
    expect(await screen.findByText('Invoices are unavailable')).toBeTruthy();
    expect(screen.queryByText(/No invoice is matched/)).toBeNull();
  });

  it('an unallocated line has no invoice section and asks for none', async () => {
    render(<BankLineDrawerBody tx={{ ...PAID, status: 'imported' }} />);
    expect(await screen.findByText('No attachments.')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Linked invoices' })).toBeNull();
    expect(asked()).toEqual([]);
  });
});

describe('supplier invoice view dimensions', () => {
  it('shows each line\'s CC1, CC2 and BU', () => {
    render(<SupplierInvoiceSummary invoiceDate="2026-10-20" subtotal={900} taxAmount={0} taxRate={0} totalAmount={900} balance={0}
      editing={false} editForm={{ invoiceNumber: '', dueDate: '', paymentTerms: '', notes: '' }} onEditFormChange={vi.fn()}
      dates={{ blocked: false, bind: () => () => undefined } as never}
      items={[{ id: 'l1', supplierInvoiceId: 'b1', description: 'Trenching', quantity: 1, unitPrice: 900, taxRate: 0, taxAmount: 0,
        lineTotal: 900, createdAt: '2026-10-20', dimensions: { cc1: 'C1 North', cc2: null, bu: 'BU1 Region', costCentre: null } }]} />);
    expect(screen.getByText('CC1: C1 North · CC2: — · BU: BU1 Region')).toBeTruthy();
  });
});

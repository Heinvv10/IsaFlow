/**
 * The supplier statement — the mirror of the customer one, and it has to stay
 * a mirror.
 *
 * Two rules are carried across deliberately, because a supplier statement that
 * disagreed with the customer statement about what counts would be worse than
 * having none:
 *
 *   - a credit note counts whether it is 'approved' or 'applied'. Filtering to
 *     'approved' alone is what hid every applied customer credit note from
 *     every statement ever sent.
 *   - a payment that has not been processed does not settle anything, but it is
 *     NAMED with its amount rather than dropped. There are 56 draft supplier
 *     payments on these books.
 *
 * And the sign runs the other way: this is a payable.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockUnsafe, recordSqlCall } from '../../helpers/sqlFragmentMock';

const sqlCalls: Array<{ sql: string; values: unknown[] }> = [];
let mockImpl: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]> =
  () => Promise.resolve([]);

vi.mock('@/lib/neon', () => ({
  sql: Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      sqlCalls.push(recordSqlCall(strings, values));
      return mockImpl(strings, ...values);
    },
    // Part of the real client. The statement queries splice the as-at
    // soft-delete predicate through it (shared/softDeleteLedgerPresence), and
    // building a fragment is NOT a query: recording it here would shift every
    // queued response after it. mockUnsafe reproduces the real client's
    // splicing (text into the SQL, values into the parameters) and rejects if
    // the fragment is awaited instead of interpolated — see the helper.
    { unsafe: mockUnsafe },
  ),
}));

import { fetchSupplierStatementData } from '@/modules/accounting/services/ap/supplierStatementService';

const COMPANY = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SUPPLIER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

const SUPP = [{ id: SUPPLIER, name: 'Fibre Supplies CC', email: 'ar@fibre.example' }];
const INVOICES = [
  { id: 'i1', number: 'SI0001', date: '2026-01-10', total_amount: 20000, status: 'approved', present: true, created_at: '2026-01-10T08:00:00Z' },
];
const PAYMENTS = [
  { id: 'p1', number: 'SP0001', date: '2026-02-05', total_amount: 8000, status: 'processed', created_at: '2026-02-05T08:00:00Z' },
];
// applied_amount DIFFERS from total_amount on purpose: a fixture where the two
// agree cannot tell which figure the statement reads. It reads the face value,
// because the note's journal takes all of it off the creditors account.
const CREDITS = [
  { id: 'c1', number: 'SCN0001', date: '2026-02-20', total_amount: 2000, applied_amount: 1200, status: 'applied', created_at: '2026-02-20T08:00:00Z' },
];

function routeMock(over: { supplier?: unknown[]; invoices?: unknown[]; payments?: unknown[]; credits?: unknown[]; lines?: number } = {}) {
  mockImpl = (strings) => {
    const q = strings.join('?');
    if (q.includes('FROM suppliers')) return Promise.resolve(over.supplier ?? SUPP);
    // The line count is its own query over the same tables; a case that asserts on it says what the database would.
    if (q.includes('AS lines')) return Promise.resolve([{ lines: over.lines ?? 3 }]);
    if (q.includes('FROM supplier_invoices')) return Promise.resolve(over.invoices ?? INVOICES);
    if (q.includes('FROM supplier_payments')) return Promise.resolve(over.payments ?? PAYMENTS);
    if (q.includes('FROM credit_notes')) return Promise.resolve(over.credits ?? CREDITS);
    return Promise.resolve([]);
  };
}

beforeEach(() => {
  sqlCalls.length = 0;
  mockImpl = () => Promise.resolve([]);
});

describe('fetchSupplierStatementData — a payable runs the other way', () => {
  it('an invoice increases what we owe and a payment reduces it', async () => {
    routeMock();
    const p = (await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31'))!;
    // 20,000 billed − 8,000 paid − 2,000 credited = 10,000 still owed.
    expect(p.summary.totalInvoiced).toBe(20000);
    expect(p.summary.totalPaid).toBe(8000);
    expect(p.summary.totalCredits).toBe(2000);
    expect(p.summary.balance).toBe(10000);
  });

  it('the running balance is positive while we still owe money', async () => {
    routeMock();
    const p = (await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31'))!;
    expect(p.transactions[0]!.balance).toBe(20000);
    expect(p.transactions[p.transactions.length - 1]!.balance).toBe(10000);
  });

  it('counts an APPLIED supplier credit note, not only an approved one', async () => {
    routeMock();
    const p = (await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31'))!;
    expect(p.transactions.some((t) => t.type === 'credit_note')).toBe(true);
    // And the query must not have removed it before the classifier saw it.
    const q = sqlCalls.find((c) => c.sql.includes('FROM credit_notes'))!;
    expect(q.sql).not.toMatch(/cn\.status\s*=/);
  });
});

describe('fetchSupplierStatementData — what it drops, it names', () => {
  it('reports an unprocessed payment in excluded, with its amount', async () => {
    routeMock({
      payments: [
        ...PAYMENTS,
        { id: 'p2', number: 'SP0002', date: '2026-03-01', total_amount: 5000, status: 'draft', created_at: '2026-03-01T08:00:00Z' },
      ],
    });
    const p = (await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31'))!;
    const ex = p.excluded.find((e) => e.id === 'p2')!;

    expect(ex.reason).toBe('payment_not_processed');
    expect(ex.amount).toBe(5000);
    // A draft payment must not have reduced what we owe.
    expect(p.summary.balance).toBe(10000);
  });

  it('takes the number of lines to account for from its own query, not from the rows it built', async () => {
    routeMock({ lines: 7 });
    expect((await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31'))!.universeTotal).toBe(7);
  });

  it('accounts for every candidate row', async () => {
    routeMock({
      payments: [
        ...PAYMENTS,
        { id: 'p2', number: 'SP0002', date: '2026-03-01', total_amount: 5000, status: 'cancelled', created_at: '2026-03-01T08:00:00Z' },
      ],
    });
    const p = (await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31'))!;
    expect(p.transactions.length + p.excluded.length).toBe(4);
  });

  it('reports the window it actually covers', async () => {
    routeMock();
    const p = (await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31'))!;
    expect(p.fromDate).toBe('2026-01-10');
    expect(p.toDate).toBe('2026-03-31');
  });

  it('pins posted_through to the latest document consumed, never now()', async () => {
    routeMock();
    const p = (await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31'))!;
    expect(p.postedThrough).toBe('2026-02-20T08:00:00.000Z');
  });

  it('returns null for a supplier in another company', async () => {
    routeMock({ supplier: [] });
    expect(await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31')).toBeNull();
  });

  // Only worth asserting because the `unsafe` mock splices the fragment the way the real client does.
  it('asks for a bill\'s reversals up to the as-at date, deleted or not', async () => {
    routeMock();
    await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31');
    const q = sqlCalls.find((c) => c.sql.includes('FROM supplier_invoices'))!;
    expect(q.sql).toContain('si.deleted_at IS NOT NULL AS deleted');
    expect(q.sql).toContain('s.id = si.gl_journal_entry_id');
    expect(q.sql).toMatch(/rule_chain\.entry_date <= \S+::date/);
    expect(q.values).toContain('2026-03-31');
  });

  it('scopes every query by company', async () => {
    routeMock();
    await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31');
    for (const table of ['FROM suppliers', 'FROM supplier_invoices', 'FROM supplier_payments', 'FROM credit_notes']) {
      const q = sqlCalls.find((c) => c.sql.includes(table));
      expect(q, table).toBeDefined();
      expect(q!.values, table).toContain(COMPANY);
    }
  });
});

describe('supplier statement — a credit note debits what its journal took off the account', () => {
  it.each(['applied', 'partially_applied', 'approved'])('debits the face value of a note that is %s', async (status) => {
    routeMock({ credits: [{ ...CREDITS[0], status }] });
    const p = (await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31'))!;
    expect(p.transactions.find((t) => t.type === 'credit_note')!.debit).toBe(2000);
    expect(p.summary.totalCredits).toBe(2000);
  });
});

describe('supplier statement — a payment counts on the days its journal stands', () => {
  // `reversals`: the dates of every entry reversing its journal in turn, later ones included; null = no journal.
  const PAYMENT = (status: string, reversals: string[] | null) => ({
    id: 'p3', number: 'SP0003', date: '2026-03-01', total_amount: 400,
    status, reversals, created_at: '2026-03-01T08:00:00Z',
  });
  const statement = async (reversals: string[] | null, status = 'cancelled') => {
    routeMock({ payments: [...PAYMENTS, PAYMENT(status, reversals)] });
    return (await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31'))!;
  };
  const lines = (p: Awaited<ReturnType<typeof statement>>) =>
    p.transactions.filter((t) => t.documentId === 'p3').map((t) => [t.type, t.date, t.debit, t.credit, t.reference]);

  it('counts a cancelled one while its reversal is dated after the as-at date', async () => {
    const p = await statement(['2026-04-15']);
    expect(lines(p)).toEqual([['payment', '2026-03-01', 400, 0, 'SP0003']]);
    expect(p.summary.balance).toBe(10000 - 400);
    expect(p.excluded.find((e) => e.id === 'p3')).toBeUndefined();
  });

  it('shows the reversal as its own line once dated, and every row is accounted for', async () => {
    const p = await statement(['2026-03-10']);
    expect(lines(p)).toEqual([['payment', '2026-03-01', 400, 0, 'SP0003'], ['reversal', '2026-03-10', 0, 400, 'Payment reversed: SP0003']]);
    expect([p.summary.balance, p.summary.totalPaid]).toEqual([10000, 8000]);
    // Invoice, two payments and a note, plus the reversal's own line. That the count query agrees is an integration case.
    expect(p.transactions.length + p.excluded.length).toBe(5);
  });

  it.each(['processed', 'cancelled'])('has a line at every change of a %s payment\'s standing', async (status) => {
    const p = await statement(['2026-03-05', '2026-03-12', '2026-03-20'], status);
    expect(lines(p)).toEqual([
      ['payment', '2026-03-01', 400, 0, 'SP0003'], ['reversal', '2026-03-05', 0, 400, 'Payment reversed: SP0003'],
      ['payment', '2026-03-12', 400, 0, 'Payment re-instated: SP0003'], ['reversal', '2026-03-20', 0, 400, 'Payment reversed: SP0003'],
    ]);
    expect([p.summary.balance, p.summary.totalPaid]).toEqual([10000, 8000]);
  });

  it('starts counting on the day a void is itself reversed', async () => {
    const p = await statement(['2026-03-01', '2026-03-10']);
    expect(lines(p)).toEqual([['payment', '2026-03-10', 400, 0, 'Payment re-instated: SP0003']]);
    expect(p.summary.balance).toBe(10000 - 400);
  });

  it('shows nothing for two changes on one day', async () => {
    expect(lines(await statement(['2026-03-05', '2026-03-05'], 'processed'))).toHaveLength(1);
  });

  it.each([[['2026-03-01']], [[]], [null]])('leaves a cancelled one off, named: reversed on its own date, never reversed, never posted (%j)', async (reversals) => {
    const p = await statement(reversals);
    expect(p.summary.balance).toBe(10000);
    expect(p.excluded.find((e) => e.id === 'p3')).toMatchObject({ reason: 'payment_not_processed', amount: 400 });
  });

  it('counts a processed one with no journal, by its status', async () => {
    expect((await statement(null, 'processed')).summary.balance).toBe(10000 - 400);
  });

  it('names a processed one whose journal was reversed on its own date', async () => {
    const p = await statement(['2026-03-01'], 'processed');
    expect(p.summary.balance).toBe(10000);
    expect(p.excluded.find((e) => e.id === 'p3')).toMatchObject({ reason: 'journal_reversed', amount: 400 });
  });

  it('reads the chain of the payment journal\'s posted reversals, in this company', async () => {
    routeMock();
    await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31');
    const q = sqlCalls.find((c) => c.sql.includes('FROM supplier_payments'))!;
    // A batch member's journal is the batch's.
    expect(q.sql).toContain('s.id = COALESCE(sp.gl_journal_entry_id');
    expect(q.sql).toMatch(/j\.reversal_of_id = rule_chain\.id[\s\S]*j\.company_id = \S+::UUID AND j\.status = 'posted'/);
    expect(q.values).toContain(COMPANY);
  });

  it('names an approved payment apart and leaves it off the balance', async () => {
    routeMock({ payments: [...PAYMENTS, { id: 'p4', number: 'SP0004', date: '2026-03-02', total_amount: 300, status: 'approved' }] });
    const p = (await fetchSupplierStatementData(COMPANY, SUPPLIER, '2026-03-31'))!;
    expect([p.summary.approvedNotPaid, p.summary.balance]).toEqual([300, 10000]);
  });
});

/**
 * A bank line's SIGN decides the direction of the journal it posts.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 *
 * `allocateTransaction` computes `isSpent` from the sign of the bank amount and
 * used it in exactly two of its four branches. The `supplier` branch always
 * posted DR Accounts Payable / CR Bank and the `customer` branch always posted
 * DR Bank / CR Accounts Receivable, whatever the line's sign. So a supplier
 * REFUND — money in — was booked as if it were a payment out: the bank was
 * credited when it should have been debited, and the account finished wrong by
 * TWICE the line value.
 *
 * Nothing failed. The call returned success and the row showed as allocated;
 * the only symptom was a bank balance that no longer tied, with no unallocated
 * line to point at. On Velocity Fibre that was R261,651.64 across five lines
 * (RohCap +R120,290 in FY26, four on-account refunds in FY27), found only by a
 * full GL-vs-bank diff on (date, signed amount).
 *
 * The customer arm had the mirror bug and no occurrence yet: a customer refund
 * (money OUT) posted DR Bank / CR AR, moving the bank the wrong way by twice.
 *
 * ── WHAT ELSE FOLLOWS THE SIGN ──────────────────────────────────────────────
 *
 * Three things, and each was wrong on a refund for its own reason:
 *
 *   · the VAT side. `vatAccountKey` is derived from `isSpent`, so a supplier
 *     refund reached for vat_OUTPUT. A refund reverses the original purchase,
 *     so it reverses INPUT tax — the account follows the alloc type, which is
 *     what the entity is, not the direction the cash happened to move.
 *   · the 4-way match. A refund is not a payment; flagging the most recent
 *     unpaid bill `payment_matched` for money coming back in is a settlement
 *     that never happened.
 *   · the receipt document. A customer refund is cash going OUT, so it must not
 *     mint a `customer_payments` row — a receipt for money the company paid.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, type MockedFunction } from 'vitest';

vi.mock('@/modules/accounting/services/bank/bankAllocationPeriod', () => ({ allocationPeriodFor: async () => 'fp-open' })); // WP2 row 12: proven in bank-wp2-12-fiscal-preflight.int
vi.mock('@/lib/neon', async () => {
  const actual = await vi.importActual<typeof import('@/lib/neon')>('@/lib/neon');
  // withSavepoint passes through: R-067's tenant fence runs its ownership read
  // inside one, and an undefined mock would make every customer allocation throw.
  return {
    sql: vi.fn(),
    withTransaction: vi.fn(),
    withSavepoint: vi.fn((_n: string, fn: () => unknown) => Promise.resolve().then(fn)),
    fmtDate: actual.fmtDate,
  };
});
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('@/modules/accounting/services/gl/journalEntryService', () => ({
  createJournalEntry: vi.fn(), postJournalEntry: vi.fn(),
}));
vi.mock('@/modules/accounting/services/gl/systemAccountResolver', () => ({
  getSystemAccountId: vi.fn(),
}));
vi.mock('@/modules/accounting/services/bank/bankTransactionQueryService', () => ({
  mapTxRow: vi.fn((row: unknown) => row),
}));
vi.mock('@/modules/accounting/services/capture/fourWayMatchService', () => ({
  recordPaymentMatch: vi.fn(),
}));

// This file is about the SIGN of the journal, not about what happens to the
// cash afterwards. The document/apply routing has its own file
// (bank/supplierBankLineDocument.test.ts); mocked here so a supplier line does
// not reach the real payment writer through a mocked `sql`.
vi.mock('@/modules/accounting/services/bank/supplierPaymentPrelock', () => ({ holdBillsForSupplierPayments: vi.fn() })); // bill locks: proven in supplier-credit-note-bank-pairs.int
vi.mock('@/modules/accounting/services/ap/supplierAutoAllocate', () => ({
  recordSupplierBankPayment: vi.fn(async () => ({
    paymentId: 'payment-1', appliedLines: [], unappliedRemainder: 0, strategy: 'off',
  })),
}));
vi.mock('@/modules/accounting/services/ap/supplierRefundDocument', () => ({
  planSupplierRefund: vi.fn(async () => ({
    amount: 0, onAccountCredit: 1e9, supplierName: 'Acme',
  })),
  recordSupplierRefund: vi.fn(async () => ({
    paymentId: 'refund-1', amount: 0, onAccountCredit: 1e9,
  })),
}));
vi.mock('@/modules/accounting/services/ar/customerRefundDocument', () => ({
  planCustomerRefund: vi.fn(async () => ({
    amount: 0, onAccountCredit: 1e9, customerName: 'Acme',
  })),
  recordCustomerRefund: vi.fn(async () => ({
    paymentId: 'crefund-1', amount: 0, onAccountCredit: 1e9,
  })),
}));
vi.mock('@/modules/accounting/services/ar/customerAutoAllocate', () => ({
  autoApplyCustomerReceipt: vi.fn(async () => ({
    appliedLines: [], unappliedRemainder: 0, strategy: 'off',
  })),
}));

import { recordSupplierBankPayment } from '@/modules/accounting/services/ap/supplierAutoAllocate';
import { sql, withTransaction } from '@/lib/neon';
import { createJournalEntry, postJournalEntry } from '@/modules/accounting/services/gl/journalEntryService';
import { getSystemAccountId } from '@/modules/accounting/services/gl/systemAccountResolver';
import { recordPaymentMatch } from '@/modules/accounting/services/capture/fourWayMatchService';
import type { JournalLineInput } from '@/modules/accounting/types/gl.types';
import { enterFakeRequestCtx } from '../helpers/requestCtx';
import { log } from '@/lib/logger';

beforeEach(() => enterFakeRequestCtx());

// The service's module graph takes ~3 s to load cold, and over 10 s on a loaded
// CI runner. Load it here, under its own budget, so a test's 10 s timeout is
// spent on the test: a first test that timed out mid-import left its queued
// `sql` rows behind for the next test to read (CI, 2026-10-08).
beforeAll(async () => {
  await import('@/modules/accounting/services/bank/bankAllocationService');
}, 60_000);

type SqlFn = MockedFunction<(...args: unknown[]) => Promise<unknown[]>>;
const mockSql = sql as unknown as SqlFn;
const mockWithTx = withTransaction as unknown as MockedFunction<
  (fn: (wTx: unknown) => Promise<void>) => Promise<void>
>;
const mockGetSystemAccountId = getSystemAccountId as MockedFunction<typeof getSystemAccountId>;
const mockCreateJE = createJournalEntry as MockedFunction<typeof createJournalEntry>;
const mockPostJE = postJournalEntry as MockedFunction<typeof postJournalEntry>;
const mockRecordPaymentMatch = recordPaymentMatch as MockedFunction<typeof recordPaymentMatch>;

const COMPANY_ID = '4a159669-2f50-46b5-a7b8-2e94dab3d495'; // Velocity Fibre
const BANK_TX_ID = 'btx-0000-0000-0000-000000000001';
const BANK_ACCOUNT_ID = 'ba-0000-0000-0000-000000000001';
const USER_ID = '00000000-0000-0000-0000-000000000001';
const SUPPLIER_ID = 'sup-0000-0000-0000-000000000001';
const CUSTOMER_ID = 'cus-0000-0000-0000-000000000001';
const AP_ID = 'ap-0000-0000-0000-000000000001';
const AR_ID = 'ar-0000-0000-0000-000000000001';
const VAT_INPUT_ID = 'vatin-0000-0000-0000-00000000001';
const VAT_OUTPUT_ID = 'vatout-0000-0000-0000-0000000001';
const JE_ID = 'je-0000-0000-0000-000000000001';
const JL_ID = 'jl-0000-0000-0000-000000000001';

function txRow(amount: number) {
  return {
    id: BANK_TX_ID,
    bank_account_id: BANK_ACCOUNT_ID,
    amount,
    transaction_date: new Date('2026-02-04'),
    status: 'imported', feed_state: 'posted',
    description: 'ROHCAP REFUND',
    reference: 'RC-1187',
  };
}

/**
 * Wire the mocks for one supplier/customer allocation.
 *
 * The `sql` queue is positional, so it mirrors the service's real read order:
 * the locked bank row, the entity name, the source-document lookup, the journal
 * line, then — for a money-OUT supplier line only — the 4-way match candidate,
 * and finally the row read back. `mockResolvedValue` backstops the tail so a
 * branch that legitimately reads one fewer time does not fall off the end.
 */
function setup(kind: 'supplier' | 'customer', amount: number) {
  mockSql
    .mockResolvedValueOnce([txRow(amount)])
    .mockResolvedValueOnce([{ name: kind === 'supplier' ? 'RohCap' : 'Fibertime' }])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: JL_ID }])
    .mockResolvedValue([txRow(amount)]);

  mockWithTx.mockImplementation(async (fn) => { await fn(vi.fn().mockResolvedValue([{ id: 'cp-1' }])); });

  mockGetSystemAccountId.mockImplementation(async (key: string) => {
    if (key === 'payable') return AP_ID;
    if (key === 'receivable') return AR_ID;
    if (key === 'vat_input') return VAT_INPUT_ID;
    if (key === 'vat_output') return VAT_OUTPUT_ID;
    throw new Error(`unexpected system account ${key}`);
  });

  mockCreateJE.mockResolvedValue({
    id: JE_ID, companyId: COMPANY_ID, entryDate: '2026-02-04',
    description: 'x', status: 'draft', source: 'auto_supplier_payment',
  } as never);
  mockPostJE.mockResolvedValue({} as never); // a posted entry; the caller reads .lateClaim off it
}

async function allocate(
  kind: 'supplier' | 'customer', amount: number, vatCode?: string,
): Promise<JournalLineInput[]> {
  setup(kind, amount);
  const { allocateTransaction } = await import(
    '@/modules/accounting/services/bank/bankAllocationService'
  );
  await allocateTransaction(
    COMPANY_ID, BANK_TX_ID, null, USER_ID, undefined, kind,
    kind === 'supplier' ? SUPPLIER_ID : CUSTOMER_ID, vatCode,
  );
  const [, jeInput] = mockCreateJE.mock.calls[0]!;
  return jeInput.lines as JournalLineInput[];
}

/** The one line touching `accountId`, which every assertion here is about. */
function lineFor(lines: JournalLineInput[], accountId: string): JournalLineInput {
  const found = lines.filter((l) => l.glAccountId === accountId);
  expect(found).toHaveLength(1);
  return found[0]!;
}

describe('allocateTransaction — supplier lines follow the sign', () => {
  // clearAllMocks keeps queued mockResolvedValueOnce rows; reset `sql` so one
  // test's unconsumed queue cannot become the next test's bank row.
  beforeEach(() => { vi.clearAllMocks(); mockSql.mockReset(); });

  it('posts DR AP / CR Bank for a payment OUT (unchanged)', async () => {
    const lines = await allocate('supplier', -115);
    expect(lineFor(lines, AP_ID)).toMatchObject({ debit: 115, credit: 0 });
    expect(lineFor(lines, BANK_ACCOUNT_ID)).toMatchObject({ debit: 0, credit: 115 });
  });

  // The regression the brief asks for by name: a positive line must NEVER post
  // DR AP / CR Bank. R120,290 in, booked as R120,290 out, is R240,580 of drift.
  it('posts DR Bank / CR AP for a refund IN — never the payment direction', async () => {
    const lines = await allocate('supplier', 120290);
    const bank = lineFor(lines, BANK_ACCOUNT_ID);
    const ap = lineFor(lines, AP_ID);
    expect(bank).toMatchObject({ debit: 120290, credit: 0 });
    expect(ap).toMatchObject({ debit: 0, credit: 120290 });
    expect(ap.debit).toBe(0);
    expect(bank.credit).toBe(0);
  });

  it('balances either way', async () => {
    for (const amount of [-115, 120290]) {
      vi.clearAllMocks();
      const lines = await allocate('supplier', amount);
      const debit = lines.reduce((s, l) => s + Number(l.debit), 0);
      const credit = lines.reduce((s, l) => s + Number(l.credit), 0);
      expect(debit).toBeCloseTo(credit, 2);
      expect(debit).toBeCloseTo(Math.abs(amount), 2);
    }
  });

  // K-016. These two asserted WHICH VAT account a supplier line reached for,
  // on both signs. The answer is now NEITHER: the bill claimed the input tax
  // when it was posted, so settling it in cash claims nothing and the arm has
  // no VAT line to put on a side. The direction rule itself still lives on the
  // `account` arm and is covered against the real database in
  // tests/integration/k016-k017-settlement-vat-adjacent.int.test.ts.
  it.each([
    ['a payment out', -115],
    ['a refund in', 115],
  ])('claims no VAT on %s, and moves AP by the gross', async (_label, amount) => {
    const lines = await allocate('supplier', amount, 'standard');
    expect(mockGetSystemAccountId).not.toHaveBeenCalledWith('vat_input', COMPANY_ID);
    expect(mockGetSystemAccountId).not.toHaveBeenCalledWith('vat_output', COMPANY_ID);
    expect(lines.filter((l) => l.glAccountId === VAT_INPUT_ID
      || l.glAccountId === VAT_OUTPUT_ID)).toHaveLength(0);
    const ap = lineFor(lines, AP_ID);
    const bank = lineFor(lines, BANK_ACCOUNT_ID);
    // The gross, on the side the sign dictates — and no vat_type either, or
    // VAT201 declares the supply a second time with the line gone.
    expect(Number(ap.debit) + Number(ap.credit)).toBeCloseTo(115, 2);
    expect(Number(bank.debit) + Number(bank.credit)).toBeCloseTo(115, 2);
    expect(ap.vatType).toBeUndefined();
    expect(lines).toHaveLength(2);
  });

  // Review, MEDIUM: the drop was invisible on the attended path too. The screen
  // renders N/A for these types, so the caller who can still send a code is an
  // MCP agent or an API client — and a correct posting with a silent discard is
  // how one keeps sending it.
  it('logs the code it discarded, and only when there was one', async () => {
    await allocate('supplier', -115, 'standard');
    const dropped = vi.mocked(log.info).mock.calls.filter(
      (c) => String(c[0]).includes('VAT code dropped'));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]![1]).toMatchObject({ allocType: 'supplier', requestedVatCode: 'standard' });

    vi.clearAllMocks();
    await allocate('supplier', -115);
    expect(vi.mocked(log.info).mock.calls.filter(
      (c) => String(c[0]).includes('VAT code dropped'))).toHaveLength(0);
  });

  it('does not 4-way match a refund against an unpaid bill', async () => {
    await allocate('supplier', 120290);
    expect(mockRecordPaymentMatch).not.toHaveBeenCalled();
  });

  it('records a payment DOCUMENT for a payment out, and matches no bill', async () => {
    // This used to assert the opposite: that the service picked the supplier's
    // most recently created unpaid bill and flagged it `payment_matched` for
    // the whole line, with `amount_paid` untouched and no payment document
    // anywhere. That guess is gone — the cash gets a document, and a bill is
    // matched only when the caller names one.
    mockSql.mockReset();
    mockSql
      .mockResolvedValueOnce([txRow(-115)])
      .mockResolvedValueOnce([{ name: 'RohCap' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: JL_ID }])
      .mockResolvedValue([txRow(-115)]);
    mockWithTx.mockImplementation(async (fn) => { await fn(vi.fn().mockResolvedValue([])); });
    mockGetSystemAccountId.mockResolvedValue(AP_ID);
    mockCreateJE.mockResolvedValue({ id: JE_ID } as never);
    mockPostJE.mockResolvedValue({} as never); // a posted entry; the caller reads .lateClaim off it

    const { allocateTransaction } = await import(
      '@/modules/accounting/services/bank/bankAllocationService'
    );
    await allocateTransaction(
      COMPANY_ID, BANK_TX_ID, null, USER_ID, undefined, 'supplier', SUPPLIER_ID,
    );
    expect(mockRecordPaymentMatch).not.toHaveBeenCalled();
    expect(recordSupplierBankPayment).toHaveBeenCalledOnce();
  });
});

describe('allocateTransaction — customer lines follow the sign', () => {
  // clearAllMocks keeps queued mockResolvedValueOnce rows; reset `sql` so one
  // test's unconsumed queue cannot become the next test's bank row.
  beforeEach(() => { vi.clearAllMocks(); mockSql.mockReset(); });

  it('posts DR Bank / CR AR for a receipt IN (unchanged)', async () => {
    const lines = await allocate('customer', 500);
    expect(lineFor(lines, BANK_ACCOUNT_ID)).toMatchObject({ debit: 500, credit: 0 });
    expect(lineFor(lines, AR_ID)).toMatchObject({ debit: 0, credit: 500 });
  });

  it('posts DR AR / CR Bank for a refund OUT — the mirror of the supplier bug', async () => {
    const lines = await allocate('customer', -500);
    const bank = lineFor(lines, BANK_ACCOUNT_ID);
    const ar = lineFor(lines, AR_ID);
    expect(ar).toMatchObject({ debit: 500, credit: 0 });
    expect(bank).toMatchObject({ debit: 0, credit: 500 });
  });

  // K-016, the mirror. The invoice raised the output tax; the receipt or the
  // refund of it only moves AR and the bank.
  it.each([
    ['a receipt in', 115],
    ['a refund out', -115],
  ])('claims no VAT on %s, and moves AR by the gross', async (_label, amount) => {
    const lines = await allocate('customer', amount, 'standard');
    expect(mockGetSystemAccountId).not.toHaveBeenCalledWith('vat_output', COMPANY_ID);
    expect(lines.filter((l) => l.glAccountId === VAT_OUTPUT_ID
      || l.glAccountId === VAT_INPUT_ID)).toHaveLength(0);
    const ar = lineFor(lines, AR_ID);
    expect(Number(ar.debit) + Number(ar.credit)).toBeCloseTo(115, 2);
    expect(ar.vatType).toBeUndefined();
    expect(lines).toHaveLength(2);
  });

  // A receipt document for money going OUT is the orphan-shaped defect this
  // codebase already paid for once: it lands in list_unapplied_receipts and on
  // the customer statement as cash that came in.
  it('does not mint a customer_payments receipt for a refund out', async () => {
    const inserts: string[] = [];
    setup('customer', -500);
    mockWithTx.mockImplementation(async (fn) => {
      await fn(vi.fn().mockImplementation((strings: TemplateStringsArray) => {
        inserts.push(strings.join(''));
        return Promise.resolve([{ id: 'cp-1' }]);
      }));
    });
    const { allocateTransaction } = await import(
      '@/modules/accounting/services/bank/bankAllocationService'
    );
    await allocateTransaction(
      COMPANY_ID, BANK_TX_ID, null, USER_ID, undefined, 'customer', CUSTOMER_ID,
    );
    expect(inserts.some((q) => /INSERT INTO customer_payments/.test(q))).toBe(false);
    expect(inserts.some((q) => /UPDATE bank_transactions/.test(q))).toBe(true);
  });

  it("mints the receipt under the caller's own id, whatever its shape", async () => {
    const binds: unknown[][] = [];
    setup('customer', 500);
    mockWithTx.mockImplementation(async (fn) => {
      await fn(vi.fn().mockImplementation((strings: TemplateStringsArray, ...values: unknown[]) => {
        if (strings.join('').includes('INSERT INTO customer_payments')) binds.push(values);
        return Promise.resolve([{ id: 'cp-1' }]);
      }));
    });
    const { allocateTransaction } = await import(
      '@/modules/accounting/services/bank/bankAllocationService'
    );
    await allocateTransaction(
      COMPANY_ID, BANK_TX_ID, null, 'Import-Bot', undefined, 'customer', CUSTOMER_ID,
    );
    expect(binds).toHaveLength(1);
    expect(binds[0]!.filter((v) => v === 'Import-Bot')).toHaveLength(2); // created_by and confirmed_by
  });

  it('still mints one for a receipt in', async () => {
    const inserts: string[] = [];
    setup('customer', 500);
    mockWithTx.mockImplementation(async (fn) => {
      await fn(vi.fn().mockImplementation((strings: TemplateStringsArray) => {
        inserts.push(strings.join(''));
        return Promise.resolve([{ id: 'cp-1' }]);
      }));
    });
    const { allocateTransaction } = await import(
      '@/modules/accounting/services/bank/bankAllocationService'
    );
    await allocateTransaction(
      COMPANY_ID, BANK_TX_ID, null, USER_ID, undefined, 'customer', CUSTOMER_ID,
    );
    expect(inserts.some((q) => /INSERT INTO customer_payments/.test(q))).toBe(true);
  });
});

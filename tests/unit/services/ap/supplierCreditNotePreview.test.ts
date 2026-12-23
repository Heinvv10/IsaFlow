/**
 * The preview says what posting will lower: a named bill takes only what it has open (the rest stays on account), no bill walks
 * the open bills oldest first. Posting keeps to it or undoes itself.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ bills: [] as Record<string, unknown>[], applied: [] as { invoiceId: string; amount: number }[], refusal: null as string | null }));
vi.mock('@/lib/neon', () => ({ sql: vi.fn(async () => db.bills), withSavepoint: vi.fn(async (_n: string, fn: () => Promise<unknown>) => fn()) }));
vi.mock('@/modules/accounting/services/ap/supplierCreditNoteRules', () => ({
  billCreditRefusal: vi.fn(async () => db.refusal), billJournalStands: vi.fn(async () => false),
  billLeftToCredit: vi.fn(async () => ({ net: 90, vat: 0 })), overBillProblem: vi.fn(() => null),
}));
vi.mock('@/modules/accounting/services/ap/supplierOpeningBill', () => ({ supplierBillKind: vi.fn(async () => 'posted') }));
vi.mock('@/modules/accounting/services/ap/supplierCreditPostingPreview', () => ({ billVatType: vi.fn(async () => 'standard'), billHasInactiveAccount: vi.fn(async () => false), postingPreview: vi.fn(async () => null) }));
vi.mock('@/modules/accounting/services/ar/creditNoteService', () => ({ approveCreditNote: vi.fn(async () => ({ id: 'cn' })), createCreditNote: vi.fn() }));
vi.mock('@/modules/accounting/services/shared/creditNoteFifo', () => ({ listCreditNoteAllocations: vi.fn(async () => db.applied) }));
vi.mock('@/modules/accounting/services/ap/supplierAutoAllocate', () => ({
  fetchOpenSupplierBills: vi.fn(async () => [{ invoiceId: 'old', invoiceNumber: 'OLD', outstanding: 30 }, { invoiceId: 'new', invoiceNumber: 'NEW', outstanding: 100 }]),
}));

import {
  OpenBillsChangedError, approveAsPreviewed, parseExpectedApplication, previewSupplierCredit,
} from '@/modules/accounting/services/ap/supplierCreditNotePreview';

const row = (id: string, status: string, total: number, outstanding: number) =>
  ({ id, invoice_number: id.toUpperCase(), status, total_amount: total, outstanding });

beforeEach(() => {
  db.bills = [row('new', 'approved', 100, 100), row('paid', 'paid', 50, 0), row('old', 'partially_paid', 90, 30)];
  db.applied = [];
  db.refusal = null;
});

describe('previewSupplierCredit', () => {
  it('lowers only the named bill, by what it has open; the rest stays on account', async () => {
    const p = await previewSupplierCredit('c', 's', 'old', 80);
    expect(p.application).toEqual([{ invoiceId: 'old', invoiceNumber: 'OLD', amount: 30 }]);
    expect(p.remainder).toBe(50);
    expect(p.bills.map((b) => b.id)).toEqual(['new', 'paid', 'old']);
  });

  it('a paid named bill lowers nothing', async () => {
    const p = await previewSupplierCredit('c', 's', 'paid', 80);
    expect(p.application).toEqual([]);
    expect(p.remainder).toBe(80);
  });

  it('without a bill, names the open bills that will be lowered, oldest first', async () => {
    const p = await previewSupplierCredit('c', 's', null, 80);
    expect(p.application).toEqual([{ invoiceId: 'old', invoiceNumber: 'OLD', amount: 30 }, { invoiceId: 'new', invoiceNumber: 'NEW', amount: 50 }]);
    expect(p.remainder).toBe(0);
  });

  it('kept on account: no bill is lowered and the whole credit remains', async () => {
    const p = await previewSupplierCredit('c', 's', null, 80, 'none');
    expect([p.application, p.remainder]).toEqual([[], 80]);
  });

  it('"linked" with no bill lowers nothing, as posting does', async () => {
    const p = await previewSupplierCredit('c', 's', null, 80, 'linked');
    expect([p.application, p.remainder]).toEqual([[], 80]);
  });

  it('does not promise the last cent, which posting counts as used', async () => {
    const p = await previewSupplierCredit('c', 's', 'old', 30.01);
    expect([p.application[0]?.amount, p.remainder]).toEqual([30, 0]);
  });

  it('does not offer a bill whose journal is reversed', async () => {
    db.bills = [...db.bills, { ...row('gone', 'approved', 10, 10), gl_journal_entry_id: 'je', journal_status: 'posted', reversed_at: new Date() }];
    const p = await previewSupplierCredit('c', 's', null, 1);
    expect(p.bills.map((b) => b.id)).toEqual(['new', 'paid', 'old']);
  });

  it('says why a bill cannot be credited and plans nothing', async () => {
    db.refusal = 'no';
    const p = await previewSupplierCredit('c', 's', 'old', 80);
    expect(p).toMatchObject({ billRefusal: 'no', application: [], remainder: 0 });
  });
});

describe('approveAsPreviewed', () => {
  const run = (expected: { invoiceId: string; amount: number }[] | undefined) => approveAsPreviewed('c', 'cn', 'u', undefined, expected);

  it('keeps a posting that applied what was shown, in any order', async () => {
    db.applied = [{ invoiceId: 'a', amount: 30 }, { invoiceId: 'b', amount: 0.1 }];
    await expect(run([{ invoiceId: 'B', amount: 0.1 }, { invoiceId: 'a', amount: 30 }])).resolves.toEqual({ id: 'cn' });
  });

  it.each([
    ['another bill', [{ invoiceId: 'b', amount: 30 }]],
    ['another amount', [{ invoiceId: 'a', amount: 29.99 }]],
    ['nothing where one was lowered', []],
  ])('refuses when it applied %s than was shown', async (_what, expected) => {
    db.applied = [{ invoiceId: 'a', amount: 30 }];
    await expect(run(expected)).rejects.toBeInstanceOf(OpenBillsChangedError);
  });

  it('reads the expected list strictly', () => {
    expect(parseExpectedApplication(undefined)).toBeUndefined();
    expect(parseExpectedApplication([])).toEqual([]);
    expect(parseExpectedApplication([{ invoiceId: 'a', amount: '1' }])).toBe('invalid');
    expect(parseExpectedApplication('x')).toBe('invalid');
  });
});

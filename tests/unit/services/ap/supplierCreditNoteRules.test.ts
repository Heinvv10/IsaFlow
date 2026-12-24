/**
 * What a supplier credit note may name: a new one a bill or an account; a bill only when it is in the company's currency, not
 * reverse-charge, and has a posted journal.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const bill = vi.hoisted(() => ({ row: null as Record<string, unknown> | null, standing: true }));
vi.mock('@/modules/accounting/services/shared/journalChainHead', () => ({
  findJournalChainHead: vi.fn(async () => ({ kind: 'head', id: 'je', standing: bill.standing })),
}));
vi.mock('@/modules/accounting/services/ap/supplierOpeningBill', () => ({ supplierBillKind: vi.fn(async () => 'posted') }));
vi.mock('@/lib/neon', () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => {
    const q = strings.join('?');
    if (q.includes('functional_currency')) return [{ functional_currency: 'ZAR', fx_documents_enabled: true }];
    if (q.includes('LEFT JOIN credit_notes')) return [{ bill_net: '60.00', bill_vat: '9.00', bill_total: '69.00', invoice_date: '2026-06-01' }];
    return q.includes('FROM supplier_invoices') && bill.row ? [bill.row] : [];
  }),
}));

import {
  SupplierCreditNoteRefusal, assertBillCanBeCredited, assertWithinBill, billCreditRefusal, overBillProblem,
} from '@/modules/accounting/services/ap/supplierCreditNoteRules';

const C = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ok = { is_drc: false, gl_journal_entry_id: 'je', currency_code: 'ZAR', currency: 'ZAR', status: 'approved', deleted_at: null };
const newNote = { glAccountId: null, vatGiven: true, mirror: false };

beforeEach(() => { bill.row = { ...ok }; bill.standing = true; });

describe('billCreditRefusal', () => {
  it('tells a person whose bill has no journal what to do instead', async () => {
    bill.row = { ...ok, gl_journal_entry_id: null };
    const said = await billCreditRefusal(C, B, newNote);
    expect(said).toContain('without naming a bill, with your own account and VAT');
    expect(said).toContain('keep it on the supplier');
  });

  it('lets a posted bill in the company currency through, and leaves a bill it cannot see to the link check', async () => {
    expect(await billCreditRefusal(C, B, newNote)).toBeNull();
    bill.row = null;
    expect(await billCreditRefusal(C, B, newNote)).toBeNull();
  });

  it.each([
    ['a reverse-charge bill', { is_drc: true }, 'reverse-charge'],
    ['a foreign bill, even with the switch on', { currency_code: 'USD' }, 'This bill is in USD'],
    ['a foreign bill named only by the legacy column', { currency: 'eur' }, 'This bill is in EUR'],
    ['a bill with no journal', { gl_journal_entry_id: null }, 'no posted journal'],
    ['a deleted bill', { deleted_at: new Date() }, 'was deleted'],
    ['a cancelled bill', { status: 'cancelled' }, 'is cancelled'],
    ['a draft bill', { status: 'draft' }, 'is draft'],
  ])('refuses %s', async (_what, over, words) => {
    bill.row = { ...ok, ...over };
    expect(await billCreditRefusal(C, B, newNote)).toContain(words);
    await expect(assertBillCanBeCredited(C, B, newNote)).rejects.toBeInstanceOf(SupplierCreditNoteRefusal);
  });

  it('refuses a bill whose journal is reversed or not posted', async () => {
    bill.standing = false;
    expect(await billCreditRefusal(C, B, newNote)).toContain('reversed or not posted');
  });

  it('a note without its own account is held to what is left of the bill, net and VAT separately', async () => {
    const note = (net: number, vat: number) => ({ net, vat, hasAccount: false, creditDate: '2026-06-10' });
    await expect(assertWithinBill(C, B, note(60, 9))).resolves.toBe(9);
    await expect(assertWithinBill(C, B, note(60, 9.01))).resolves.toBe(9); // a cent of rounding: what is left
    await expect(assertWithinBill(C, B, note(60.01, 0))).rejects.toThrow(/Choose an account for the rest/);
    await expect(assertWithinBill(C, B, note(10, 9.02))).rejects.toThrow(/Lower the VAT/);
  });

  it('with an account the excess is allowed, and VAT beyond the bill\'s only as the VAT on that excess', async () => {
    const note = (net: number, vat: number) => ({ net, vat, hasAccount: true, creditDate: '2026-06-10' });
    await expect(assertWithinBill(C, B, note(160, 24))).resolves.toBe(24);
    await expect(assertWithinBill(C, B, note(160, 24.02))).rejects.toThrow(/Lower the VAT/);
    await expect(assertWithinBill(C, B, note(60, 9.02))).rejects.toThrow(/Lower the VAT/);
  });

  it('tells the person posting a draft to cancel it', async () => {
    bill.row = { ...ok, is_drc: true };
    expect(await billCreditRefusal(C, B, { noteId: 'n' })).toContain('Cancel this draft and ask your accountant.');
    expect(await billCreditRefusal(C, B, newNote)).not.toContain('Cancel this draft');
  });

  it('an opening balance: header VAT is the cap; without it, the standard-rate share of the note at the bill\'s date', () => {
    const note = (net: number, vat: number) => ({ net, vat, hasAccount: true, creditDate: '2026-06-10' });
    const bare = { net: 115, vat: 0, gross: 115, headerVat: false, billDate: '2026-06-01' };
    expect(overBillProblem(bare, note(20, 3), true)).toBeNull();
    expect(overBillProblem(bare, note(19, 4), true)).toMatch(/at most .*3.00 VAT/);
    const carrying = { ...bare, net: 113, vat: 2, headerVat: true };
    expect(overBillProblem(carrying, note(21, 2), true)).toBeNull();
    expect(overBillProblem(carrying, note(20, 3), true)).toMatch(/Lower the VAT/);
  });

  it('caps the VAT on an excess on whole cents: R33.30 at 15% is R5.00', () => {
    const left = { net: 0, vat: 0, gross: 0, headerVat: false, billDate: '2026-06-01' };
    expect(overBillProblem(left, { net: 33.3, vat: 5, hasAccount: true, creditDate: '2026-06-10' })).toBeNull();
    expect(overBillProblem(left, { net: 33.3, vat: 5.01, hasAccount: true, creditDate: '2026-06-10' })).toMatch(/Lower the VAT/);
  });
});

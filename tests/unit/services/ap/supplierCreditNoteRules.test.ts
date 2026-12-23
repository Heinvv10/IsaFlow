/**
 * What a supplier credit note may name: a new one a bill or an account; a bill only when it is in the company's currency, not
 * reverse-charge, and has a posted journal.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const bill = vi.hoisted(() => ({ row: null as Record<string, unknown> | null }));
vi.mock('@/lib/neon', () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => {
    const q = strings.join('?');
    if (q.includes('functional_currency')) return [{ functional_currency: 'ZAR', fx_documents_enabled: true }];
    return q.includes('FROM supplier_invoices') && bill.row ? [bill.row] : [];
  }),
}));

import {
  SupplierCreditNoteRefusal, assertBillCanBeCredited, billCreditRefusal,
} from '@/modules/accounting/services/ap/supplierCreditNoteRules';

const C = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ok = { is_drc: false, gl_journal_entry_id: 'je', currency_code: 'ZAR', currency: 'ZAR' };
const newNote = { glAccountId: null, vatGiven: true, mirror: false };

beforeEach(() => { bill.row = { ...ok }; });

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
  ])('refuses %s', async (_what, over, words) => {
    bill.row = { ...ok, ...over };
    expect(await billCreditRefusal(C, B, newNote)).toContain(words);
    await expect(assertBillCanBeCredited(C, B, newNote)).rejects.toBeInstanceOf(SupplierCreditNoteRefusal);
  });

  it('tells the person posting a draft to cancel it', async () => {
    bill.row = { ...ok, is_drc: true };
    expect(await billCreditRefusal(C, B, { noteId: 'n' })).toContain('Cancel this draft and ask your accountant.');
    expect(await billCreditRefusal(C, B, newNote)).not.toContain('Cancel this draft');
  });
});

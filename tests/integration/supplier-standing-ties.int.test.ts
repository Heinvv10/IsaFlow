/**
 * A document stands on a date when its journal's chain holds an ODD number of entries up to that date. Reversals here
 * fall on different days, so the days between them are tested: each one is a statement line, and every figure follows
 * the creditors account through them. Disposable DB only.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fmtDate } from '@/lib/fmtDate';
import { sql } from '@/lib/neon';
import { voidSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentWorkflowService';
import { cancelCreditNote } from '@/modules/accounting/services/ar/creditNoteCancelService';
import { softDelete } from '@/modules/accounting/services/core/softDeleteService';
import { reverseJournalEntry } from '@/modules/accounting/services/gl/journalEntryPostingService';
import { reverseBatch } from '@/modules/accounting/services/ap/batchPaymentReversal';
import { getUnappliedCreditNotes } from '@/modules/accounting/services/shared/agedNetting';
import { partyLedgerCheck } from '@/modules/accounting/services/reconciliation/partyLedgerCheckService';
import { fetchSupplierStatementData } from '@/modules/accounting/services/ap/supplierStatementService';
import statementRoute from '../../pages/api/accounting/supplier-statement-detail';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import {
  COMPANY, USER, OTHER, supplier, bill, payment, batchPayment, credit, fresh, ties, five, gl, close, inTx, get, cents,
} from './helpers/supplierTies';

type Table = 'supplier_payments' | 'supplier_payment_batches' | 'credit_notes' | 'supplier_invoices';
const journalOf = async (table: Table, id: string) => String(((await sql.unsafe(
  `SELECT gl_journal_entry_id AS j FROM ${table} WHERE id = $1::UUID AND company_id = $2::UUID`, [id, COMPANY])) as { j: string }[])[0]!.j);
const contraOf = async (journal: string) => String(((await sql`SELECT id FROM gl_journal_entries
   WHERE company_id = ${COMPANY}::UUID AND reversal_of_id = ${journal}::UUID`) as { id: string }[])[0]!.id);
/** Reverses a journal by hand, as the journal page does, on the given day. */
const reverse = async (journal: string, reversalDate: string) =>
  (await inTx(() => reverseJournalEntry(COMPANY, journal, USER, { reversalDate }))).id;
/** Reversed on 10 February and re-instated on 10 March. */
async function outFromFebruaryToMarch(journal: string) {
  await reverse(await reverse(journal, '2026-02-10'), '2026-03-10');
}

const DAYS = ['2026-01-31', '2026-02-10', '2026-03-09', '2026-03-10', '2027-12-31'];
/** The page, list, assistant and ledger report against the account, date by date. */
async function screens(dates: string[]) {
  const account: number[] = [];
  for (const date of dates) {
    const owed = cents(await gl(date));
    const { page, list, assistant, ledger } = await five(date);
    expect({ date, page, list, assistant, ledger }).toEqual({ date, page: owed, list: owed, assistant: owed, ledger: owed });
    account.push(owed);
  }
  return account;
}
/** The statement's lines but the first bill's, as type and date; also holds the line count to the database's own. */
async function lines(first = 'B') {
  const data = (await fetchSupplierStatementData(COMPANY, supplier, '2027-12-31'))!;
  expect(data.universeTotal).toBe(data.transactions.length + data.excluded.length);
  const page = (await get(statementRoute, { supplier_id: supplier, as_at_date: '2027-12-31' })).transactions as unknown as Array<{ type: string; date: string; reference: string }>;
  return page.filter((t) => t.reference !== first).map((t) => [t.type, t.date]);
}

/** The part of aged minus statement the ledger check cannot account for, on a date. */
const unexplained = async (asAt: string) => (await partyLedgerCheck(COMPANY, 'supplier', supplier, asAt))!.totals.agedBridge.unexplained;

/** What the ledger check says of a document's status or difference on a date, as class, bridge and amount. */
async function named(asAt: string) {
  const c = (await partyLedgerCheck(COMPANY, 'supplier', supplier, asAt))!;
  return c.documents.flatMap((d) => d.flags.filter((f) => f.bridge !== 'subledger_trail').map((f) => [f.class, f.bridge, f.amount]));
}

const KINDS = [
  { kind: 'a payment on account', named: -500, type: 'payment', on: '2026-01-20', counted: 650, allFive: true,
    make: async () => { const p = await payment('2026-01-20', 500, null, 'processed'); return { journal: () => journalOf('supplier_payments', p), undo: () => inTx(() => voidSupplierPayment(COMPANY, p, USER)) }; } },
  { kind: 'a payment batch', named: -400, type: 'payment', on: '2026-01-25', counted: 750, allFive: false,
    make: async (b: string) => { const batch = await batchPayment('2026-01-25', 400, b); return { journal: () => journalOf('supplier_payment_batches', batch), undo: () => inTx(() => reverseBatch(COMPANY, batch, USER)) }; } },
  { kind: 'a credit note', named: -115, type: 'debit_note', on: '2026-01-21', counted: 1035, allFive: false,
    make: async () => { const c = await credit('2026-01-21', 100, undefined, true); return { journal: () => journalOf('credit_notes', c), undo: () => inTx(() => cancelCreditNote(COMPANY, c, USER, 'entered twice')) }; } },
  { kind: 'a bill', named: 115, type: 'invoice', on: '2026-01-15', counted: 1265, allFive: false,
    make: async () => { const g = await bill('G', '2026-01-15', 100); return { journal: () => journalOf('supplier_invoices', g), undo: () => inTx(() => softDelete(COMPANY, 'supplier_invoice', g, USER, { allowReversal: true })) }; } },
];

describe('a document counts on the days its journal stands, and on no others', () => {
  beforeAll(async () => {
    assertDisposable();
    for (const u of [USER, OTHER]) await sql`INSERT INTO users (id, email, role, is_active) VALUES (${u}, ${u + '@test.local'}, 'admin', true)`;
  }, 120_000);

  it.each(KINDS)('$kind reversed, re-instated on a later day and undone later still', async ({ type, on, counted, allFive, named: amount, make }) => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    const doc = await make(b);
    await outFromFebruaryToMarch(await doc.journal());
    const live = [counted, 1150, 1150, counted, counted];
    expect(await (allFive ? ties : screens)(DAYS)).toEqual(live);
    expect(await lines()).toEqual([[type, on], ['reversal', '2026-02-10'], [type, '2026-03-10']]);
    expect([await named('2026-02-28'), await named('2026-03-31')])
      .toEqual([[['reversed_journal_live_document', 'document_status', amount]], []]);
    expect([await unexplained('2026-02-28'), await unexplained('2026-03-31')]).toEqual([0, 0]);
    await close('2026-03-31');
    await doc.undo(); // the month of the last reversal is closed: dated today
    expect(await ties(DAYS)).toEqual([counted, 1150, 1150, counted, 1150]);
    expect(await lines()).toEqual([[type, on], ['reversal', '2026-02-10'], [type, '2026-03-10'], ['reversal', fmtDate(new Date())]]);
    expect(await named('2026-02-28')).toEqual([]); // no longer active
  }, 600_000);

  /** Each voided while its month is open, so the void is dated back to the payment; returns the voided journal. */
  const VOIDED = [
    { kind: 'a payment', counted: 650, make: async (b: string) => {
      const p = await payment('2026-01-20', 500, b, 'processed');
      await inTx(() => voidSupplierPayment(COMPANY, p, USER));
      return journalOf('supplier_payments', p);
    } },
    { kind: 'a payment batch', counted: 750, make: async (b: string) => {
      const batch = await batchPayment('2026-01-20', 400, b);
      const journal = await journalOf('supplier_payment_batches', batch);
      await inTx(() => reverseBatch(COMPANY, batch, USER));
      return journal;
    } },
  ];
  it.each(VOIDED)('$kind voided, and the void itself reversed later, counts from that day', async ({ counted, make }) => {
    await fresh();
    const journal = await make(await bill('B', '2026-01-10', 1000));
    await reverse(await contraOf(journal), '2026-03-10');
    expect(await ties(['2026-01-31', '2026-03-09', '2026-03-10', '2027-12-31'])).toEqual([1150, 1150, counted, counted]);
    expect(await lines()).toEqual([['payment', '2026-03-10']]);
  }, 300_000);

  it('a payment reversed on its own date is named as left off; re-instated later it shows from that day', async () => {
    await fresh();
    await bill('B', '2026-01-10', 1000);
    const p = await payment('2026-01-20', 500, null, 'processed');
    const contra = await reverse(await journalOf('supplier_payments', p), '2026-01-20');
    expect(await ties(['2026-01-31', '2027-12-31'])).toEqual([1150, 1150]);
    const off = (await fetchSupplierStatementData(COMPANY, supplier, '2027-12-31'))!;
    expect([off.excluded.map((e) => [e.reason, e.amount]), off.universeTotal]).toEqual([[['journal_reversed', 500]], 2]);
    await reverse(contra, '2026-03-10');
    expect(await ties(['2026-03-09', '2026-03-10'])).toEqual([1150, 650]);
    expect(await lines()).toEqual([['payment', '2026-03-10']]);
  }, 300_000);

  it('reads a live bill on the aged report from the bill\'s own record, not from its journal', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    await reverse(await journalOf('supplier_invoices', b), '2026-02-10');
    const owed = cents(await gl('2026-02-28'));
    expect({ owed, ...(await five('2026-02-28')) }).toEqual({ owed: 0, page: 0, list: 0, assistant: 0, ledger: 0, aged: 1150 });
  }, 300_000);

  // A cancel that posted no reversal (the product's own cancels always post one) leaves the money on the account.
  const skipReversal = async (table: 'supplier_payments' | 'credit_notes', id: string) => {
    await sql.unsafe(`UPDATE ${table} SET status = 'cancelled'${table === 'credit_notes' ? ', applied_amount = 0' : ''}
      WHERE id = $1::UUID AND company_id = $2::UUID`, [id, COMPANY]);
    await sql`DELETE FROM credit_note_allocations WHERE company_id = ${COMPANY}::UUID`;
    await sql`UPDATE supplier_invoices SET amount_paid = 0 WHERE company_id = ${COMPANY}::UUID`;
  };
  it.each([
    { kind: 'payment', owed: 650, flag: ['cancelled_payment_journal_stands', 'statement_vs_gl', 500],
      make: async (b: string) => skipReversal('supplier_payments', await payment('2026-01-20', 500, b, 'processed')) },
    { kind: 'credit note', owed: 1035, flag: ['excluded_document_has_live_journal', 'statement_vs_gl', 115],
      make: async () => skipReversal('credit_notes', await credit('2026-01-20', 100, undefined, true)) },
  ])('the ONE deliberate difference from the account: a cancelled $kind whose journal was never reversed', async ({ owed, flag, make }) => {
    await fresh();
    await make(await bill('B', '2026-01-10', 1000));
    expect({ owed: cents(await gl('2026-02-28')), ...(await five('2026-02-28')) })
      .toEqual({ owed, page: 1150, list: 1150, assistant: 1150, ledger: 1150, aged: 1150 });
    expect(await named('2026-02-28')).toEqual([flag]);
  }, 300_000);

  it('the aged creditors footer counts a credit note cancelled later, as at a date before the cancel', async () => {
    await fresh();
    await bill('B', '2026-01-10', 1000);
    const c = await credit('2026-01-31', 100, undefined, true);
    await close('2026-02-28');
    await inTx(() => cancelCreditNote(COMPANY, c, USER, 'entered twice'));
    const footer = async (asAt: string) => { const f = await getUnappliedCreditNotes(COMPANY, 'supplier', asAt); return [f.count, cents(f.amount), f.sample.length]; };
    expect([await footer('2026-02-28'), await footer('2027-12-31')]).toEqual([[1, 115, 1], [0, 0, 0]]);
  }, 300_000);

  // The rule and the statement's line count share one lookup of the reversal dates, so a fault there moves both together
  // and the count cannot see it. Each fault below is put into that lookup's SQL; the creditors account does.
  const today = () => fmtDate(new Date());
  it.each([
    ['finds no reversal', false, () => '2026-02-28', (q: string) => q.replace('FILTER (WHERE rule_chain.depth > 0)', 'FILTER (WHERE FALSE)')],
    ['dates the reversal wrongly', false, () => '2026-02-28', (q: string) => q.replace('to_char(rule_chain.entry_date', 'to_char(rule_chain.entry_date - 500')],
    ['stops at the first of several reversals', true, () => '2026-02-28', (q: string) => q.replace('rule_chain.depth > 0)', 'rule_chain.depth = 1)')],
  ])('a lookup that %s breaks the tie to the creditors account, while the line count still agrees', async (_, reinstated, asAt, fault) => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    const p = await payment('2026-01-20', 500, b, 'processed');
    if (reinstated) { // both the same day, the month open
      const journal = await journalOf('supplier_payments', p);
      await reverse(await reverse(journal, '2026-01-20'), '2026-01-20');
    }
    await close('2026-02-28');
    await inTx(() => voidSupplierPayment(COMPANY, p, USER));
    const real = sql.unsafe;
    const spy = vi.spyOn(sql, 'unsafe').mockImplementation(((q: string, values?: unknown[]) => real(fault(q), values)) as typeof sql.unsafe);
    try {
      const owed = cents(await gl(asAt()));
      const { page, list, assistant, ledger } = await five(asAt()); // five() itself refuses a count that does not add up
      expect([page, list, assistant, ledger]).not.toContain(owed);
      const data = (await fetchSupplierStatementData(COMPANY, supplier, asAt()))!;
      expect(data.universeTotal).toBe(data.transactions.length + data.excluded.length);
    } finally { spy.mockRestore(); }
  }, 300_000);
});

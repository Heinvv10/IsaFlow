/**
 * R-084, the other direction: books that genuinely DIFFER still report the
 * difference, named, with the right amount and sign, and a residual of 0.
 *
 * The fix teaches the reconciliation that a cancelled document owns the
 * reversal of its journal, that a batch owns its payments' journal, and that a
 * payment applied to several documents splits its posting between them. Each
 * rule, widened one step too far, would swallow a real difference. So each
 * gets a company of its own whose books do NOT tie, through a real service:
 *
 *   HR-AR / HR-AP  a LIVE payment's journal reversed by hand: the ledger has
 *                  the cash back, the invoice still reads as paid. The reversal
 *                  is claimed by nothing — the payment is not cancelled.
 *   VD             a receipt voided with its reversal dated LATER: between the
 *                  two, the ledger holds cash the subledger has let go of.
 *   BV             one payment of a processed batch voided on its own: the
 *                  bill reopens, the batch journal stands.
 *   PA             a receipt of 1000 applied 400 + 400: 200 is unapplied cash.
 *   HR-CN          a LIVE applied credit note's journal reversed by hand.
 *   HR-SCN         an unlinked supplier credit note's journal reversed by hand:
 *                  the subledger still carries the credit.
 *   CK-AR / CK-AP  a payment cancelled after its month closed: the reversal
 *                  lands today and the allocation rows STAY on the cancelled
 *                  payment. Between the two, its cash is unapplied — a
 *                  cancelled payment applies nothing, whatever rows it keeps.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { reconcileSubledger } from '@/modules/accounting/services/reconciliation/subledgerReconciliationService';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import {
  MID, TODAY, shift, newBooks, seedCompany, cleanup, inTx, arDoc, apDoc, receipt, payment, creditNote,
  voidDoc, voidPayment, cancelReceipt, batch, handReverse, journalOf, type R084Books,
} from './helpers/r084Fixture';

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;
const made: R084Books[] = [];

async function books(): Promise<R084Books> {
  const b = newBooks();
  made.push(b);
  await seedCompany(b);
  return b;
}

interface Expected { type: string; amount: number; documentIds: string[] }

async function controlItems(b: R084Books, role: 'ar' | 'ap', asAt: string) {
  const r = await inTx(b, () => reconcileSubledger(b.company, role, asAt));
  return {
    difference: r.difference,
    unexplained: r.unexplainedDifference,
    items: r.reconcilingItems
      .filter((i) => i.bridge === 'subledger_to_control')
      .map((i) => ({ type: i.type, amount: i.amount, documentIds: i.documentIds })),
  };
}

const expectItems = (difference: number, items: Expected[]) => ({ difference, unexplained: 0, items });

/** Split the year at `shift(-12)` so the settlements' month can be closed under them. */
async function splitPeriod(b: R084Books): Promise<void> {
  const { sql } = await import('@/lib/neon');
  await sql`UPDATE fiscal_periods SET end_date = ${shift(-12)}::date WHERE company_id = ${b.company}::UUID`;
  await sql`INSERT INTO fiscal_periods (company_id, period_name, period_number, fiscal_year, start_date, end_date, status)
            VALUES (${b.company}::UUID, ${'R084 later ' + b.tag}, 2, 2026, ${shift(-11)}::date, '2026-12-31', 'open')`;
}
async function closeFirstPeriod(b: R084Books): Promise<void> {
  const { sql } = await import('@/lib/neon');
  await sql`UPDATE fiscal_periods SET status = 'closed' WHERE company_id = ${b.company}::UUID AND period_number = 1`;
}
/** The premise of CK: the reversal is dated AFTER the reporting date, and the allocation survived. */
async function reversalDateAndAllocations(b: R084Books, table: 'customer_payments' | 'supplier_payments', p: string) {
  const { sql, fmtDate } = await import('@/lib/neon');
  const alloc = table === 'customer_payments' ? 'customer_payment_allocations' : 'payment_allocations';
  const [r] = (await sql`
    SELECT rev.entry_date,
           (SELECT COUNT(*)::INT FROM ${sql.unsafe(alloc)} a WHERE a.payment_id = ${p}::UUID) AS allocations
    FROM ${sql.unsafe(table)} pay
    JOIN gl_journal_entries rev ON rev.reversal_of_id = pay.gl_journal_entry_id AND rev.company_id = pay.company_id
    WHERE pay.id = ${p}::UUID AND pay.company_id = ${b.company}::UUID`) as { entry_date: Date | string; allocations: number }[];
  return { reversedOn: fmtDate(r!.entry_date), allocations: r!.allocations };
}

describeIfDb('R-084 a genuine difference is still found, per shape', () => {
  afterAll(async () => { for (const b of made) await cleanup(b); }, 180000);

  it('HR-AR: a live receipt reversed by hand — its reversal is a posting with no document, -400', async () => {
    assertDisposable();
    const b = await books();
    const inv = await arDoc(b, '-I');
    const rev = await handReverse(b, await journalOf(b, 'customer_payments', await receipt(b, '-P', 400, [[inv, 400]])));
    expect(await controlItems(b, 'ar', TODAY)).toEqual(expectItems(-400, [
      { type: 'posting_with_no_document', amount: -400, documentIds: [rev] },
    ]));
  }, 120000);

  it('HR-AP: a live supplier payment reversed by hand — the mirror, -400', async () => {
    const b = await books();
    const bill = await apDoc(b, '-B');
    const rev = await handReverse(b, await journalOf(b, 'supplier_payments', await payment(b, '-P', 400, [[bill, 400]])));
    expect(await controlItems(b, 'ap', TODAY)).toEqual(expectItems(-400, [
      { type: 'posting_with_no_document', amount: -400, documentIds: [rev] },
    ]));
  }, 120000);

  it('VD: a receipt voided with a later reversal — between the two its cash is unapplied, +400; after, nothing', async () => {
    const b = await books();
    const inv = await arDoc(b, '-I');
    const p = await receipt(b, '-P', 400, [[inv, 400]]);
    await voidDoc(b, 'customer', p, shift(-10));
    expect(await controlItems(b, 'ar', MID)).toEqual(expectItems(400, [
      { type: 'unapplied_receipt', amount: 400, documentIds: [p] },
    ]));
    expect(await controlItems(b, 'ar', TODAY)).toEqual(expectItems(0, []));
  }, 120000);

  it('BV: one payment of a processed batch voided — the batch journal still carries it, +400 against the batch', async () => {
    const b = await books();
    const b1 = await apDoc(b, '-B1');
    const b2 = await apDoc(b, '-B2');
    const batchId = await batch(b, [[[b1, 400]], [[b2, 300]]]);
    const { sql } = await import('@/lib/neon');
    const [first] = (await sql`
      SELECT p.id FROM supplier_payments p JOIN payment_allocations a ON a.payment_id = p.id
      WHERE p.company_id = ${b.company}::UUID AND a.invoice_id = ${b1}::UUID`) as { id: string }[];
    await voidPayment(b, first!.id);
    expect(await controlItems(b, 'ap', TODAY)).toEqual(expectItems(400, [
      { type: 'unapplied_receipt', amount: 400, documentIds: [batchId] },
    ]));
  }, 120000);

  it('PA: a receipt of 1000 applied 400 + 400 — 200 unapplied, and no document is named', async () => {
    const b = await books();
    const i1 = await arDoc(b, '-I1');
    const i2 = await arDoc(b, '-I2');
    const p = await receipt(b, '-P', 1000, [[i1, 400], [i2, 400]]);
    expect(await controlItems(b, 'ar', TODAY)).toEqual(expectItems(200, [
      { type: 'unapplied_receipt', amount: 200, documentIds: [p] },
    ]));
  }, 120000);

  it('HR-CN: a live linked credit note reversed by hand — its reversal is a posting with no document, -230', async () => {
    const b = await books();
    const cn = await creditNote(b, '-CN', 'customer', await arDoc(b, '-I'));
    const rev = await handReverse(b, await journalOf(b, 'credit_notes', cn));
    expect(await controlItems(b, 'ar', TODAY)).toEqual(expectItems(-230, [
      { type: 'posting_with_no_document', amount: -230, documentIds: [rev] },
    ]));
  }, 120000);

  it('HR-SCN: an unlinked supplier credit note reversed by hand — the subledger still carries it, -230', async () => {
    const b = await books();
    await apDoc(b, '-B');
    const cn = await creditNote(b, '-CN', 'supplier', null);
    const rev = await handReverse(b, await journalOf(b, 'credit_notes', cn));
    expect(await controlItems(b, 'ap', TODAY)).toEqual(expectItems(-230, [
      { type: 'posting_with_no_document', amount: -230, documentIds: [rev] },
    ]));
  }, 120000);

  it('CK-AR: a receipt cancelled after its month closed — at a date between, its cash is unapplied, +400', async () => {
    const b = await books();
    await splitPeriod(b);
    const inv = await arDoc(b, '-I');
    const p = await receipt(b, '-P', 400, [[inv, 400]]);
    await closeFirstPeriod(b);
    await cancelReceipt(b, p);
    expect(await reversalDateAndAllocations(b, 'customer_payments', p)).toEqual({ reversedOn: TODAY, allocations: 1 });
    expect(await controlItems(b, 'ar', MID)).toEqual(expectItems(400, [
      { type: 'unapplied_receipt', amount: 400, documentIds: [p] },
    ]));
    expect(await controlItems(b, 'ar', TODAY)).toEqual(expectItems(0, []));
  }, 120000);

  it('CK-AP: a supplier payment voided after its month closed — the mirror, +400', async () => {
    const b = await books();
    await splitPeriod(b);
    const bill = await apDoc(b, '-B');
    const p = await payment(b, '-P', 400, [[bill, 400]]);
    await closeFirstPeriod(b);
    await voidPayment(b, p);
    expect(await reversalDateAndAllocations(b, 'supplier_payments', p)).toEqual({ reversedOn: TODAY, allocations: 1 });
    expect(await controlItems(b, 'ap', MID)).toEqual(expectItems(400, [
      { type: 'unapplied_receipt', amount: 400, documentIds: [p] },
    ]));
    expect(await controlItems(b, 'ap', TODAY)).toEqual(expectItems(0, []));
  }, 120000);
});

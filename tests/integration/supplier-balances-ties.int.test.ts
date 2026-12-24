/**
 * One rule for what is owed to a supplier: the statement page, the balances list, the statement given to connected
 * assistants, the ledger report and the aged creditors (netted) each equal the creditors account, before, on and after a
 * month end and the tax year end. Documents are written by the product's own services. Disposable DB only.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { sql } from '@/lib/neon';
import { processSupplierPayment, voidSupplierPayment } from '@/modules/accounting/services/ap/supplierPaymentWorkflowService';
import { cancelCreditNote } from '@/modules/accounting/services/ar/creditNoteCancelService';
import { softDelete } from '@/modules/accounting/services/core/softDeleteService';
import { reverseBatch } from '@/modules/accounting/services/ap/batchPaymentReversal';
import { getUnappliedCreditNotes } from '@/modules/accounting/services/shared/agedNetting';
import statementRoute from '../../pages/api/accounting/supplier-statement-detail';
import { getUnappliedDocuments } from '@/modules/accounting/services/shared/unappliedDocuments';
import { getSupplierStatementBalances } from '@/modules/accounting/services/ap/supplierStatementBalancesService';
import { fetchSupplierStatementData } from '@/modules/accounting/services/ap/supplierStatementService';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import {
  COMPANY, USER, OTHER, supplier, bill, payment, batchPayment, credit, fresh, ties, approvedLine, close, inTx, get, report, cents,
  reversedToday,
} from './helpers/supplierTies';

describe('what is owed to a supplier equals the creditors account everywhere', () => {
  beforeAll(async () => {
    assertDisposable();
    for (const u of [USER, OTHER]) await sql`INSERT INTO users (id, email, role, is_active) VALUES (${u}, ${u + '@test.local'}, 'admin', true)`;
  }, 120_000);

  it('draft, pending and draft-payment: nothing moves', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    await bill('D', '2026-01-11', 100, 'draft', false);
    await bill('P', '2026-01-11', 100, 'pending_approval', false);
    await payment('2026-01-20', 50, b, 'draft');
    await credit('2026-01-21', 100, undefined, false);
    expect(await ties()).toEqual([1150, 1150, 1150, 1150, 1150, 1150]);
    expect(await approvedLine()).toEqual([0, 0]);
    // No draft is a line or part of a total; each is named apart.
    const data = (await fetchSupplierStatementData(COMPANY, supplier, '2027-12-31'))!;
    expect([data.transactions.map((t) => t.reference), data.summary.balance, data.summary.totalInvoiced, data.summary.totalPaid, data.summary.totalCredits])
      .toEqual([['B'], 1150, 1150, 0, 0]);
    expect(data.excluded.map((e) => e.reason).sort())
      .toEqual(['credit_note_not_live', 'invoice_draft', 'invoice_pending_approval', 'payment_not_processed']);
  }, 300_000);

  it('an approved payment, set against a bill or not, lowers nothing until processed and is named apart', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    const allocated = await payment('2026-01-31', 500, b, 'approved');
    await payment('2026-02-28', 200, null, 'approved');
    expect(await ties()).toEqual([1150, 1150, 1150, 1150, 1150, 1150]);
    expect([await approvedLine('2026-01-31'), await approvedLine()]).toEqual([[500, 500], [700, 700]]);
    await inTx(() => processSupplierPayment(COMPANY, allocated, USER));
    expect(await ties()).toEqual([650, 650, 650, 650, 650, 650]);
    expect(await approvedLine()).toEqual([200, 200]);
  }, 300_000);

  it('a processed payment voided after its month closed counts until the reversal', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    const p = await payment('2026-02-01', 500, b, 'processed');
    await close('2026-02-28');
    await inTx(() => voidSupplierPayment(COMPANY, p, USER));
    expect(await ties()).toEqual(reversedToday([1150, 650], 1150));
  }, 300_000);

  it('a payment on account voided after its month closed, the same', async () => {
    await fresh();
    await bill('B', '2026-01-10', 1000);
    const p = await payment('2026-01-31', 200, null, 'processed');
    await close('2026-02-28');
    await inTx(() => voidSupplierPayment(COMPANY, p, USER));
    expect(await ties()).toEqual(reversedToday([950], 1150));
  }, 300_000);

  it.each(['against a bill', 'on its own'])('a credit note %s cancelled after its month closed counts until the reversal', async (which) => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    const c = await credit('2026-01-31', 100, which === 'on its own' ? undefined : b, true);
    await close('2026-02-28');
    await inTx(() => cancelCreditNote(COMPANY, c, USER, 'entered twice'));
    expect(await ties()).toEqual(reversedToday([1035], 1150));
  }, 300_000);

  it('a cancellation while the month is open is dated back: never owed, and no line is shown', async () => {
    await fresh();
    await bill('B', '2026-01-10', 1000);
    const p = await payment('2026-01-20', 200, null, 'processed');
    const c = await credit('2026-01-21', 100, undefined, true);
    await inTx(() => voidSupplierPayment(COMPANY, p, USER));
    await inTx(() => cancelCreditNote(COMPANY, c, USER, 'entered twice'));
    expect(await ties()).toEqual([1150, 1150, 1150, 1150, 1150, 1150]);
    const statement = await get(statementRoute, { supplier_id: supplier, as_at_date: '2027-12-31' });
    expect(statement.transactions).toHaveLength(1);
  }, 300_000);

  it('a bill deleted after its month closed stays with a line for the reversal, so a period opens where the last closed', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    await close('2026-02-28');
    await inTx(() => softDelete(COMPANY, 'supplier_invoice', b, USER, { allowReversal: true }));
    expect(await ties()).toEqual([1150, 1150, 1150, 1150, 0, 0]);
    const reversedOn = String(((await sql`SELECT to_char(entry_date, 'YYYY-MM-DD') AS d FROM gl_journal_entries WHERE company_id = ${COMPANY}::UUID AND reversal_of_id IS NOT NULL`) as { d: string }[])[0]!.d);
    const after = await report({ dateFrom: '2026-02-01', dateTo: '2027-12-31' }) as unknown as { opening_balance: number; transactions: Array<{ type: string; transaction_date: string; debit: number; credit: number }> };
    expect([after.opening_balance, after.transactions.map((t) => [t.type, t.transaction_date, t.debit, t.credit])])
      .toEqual([1150, [['reversal', reversedOn, 0, 1150]]]);
  }, 300_000);

  it('a payment batch reversed after its month closed counts until the reversal', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    const batch = await batchPayment('2026-01-25', 400, b);
    expect(await ties(['2026-01-31', '2027-12-31'])).toEqual([750, 750]);
    await close('2026-02-28');
    await inTx(() => reverseBatch(COMPANY, batch, USER));
    expect(await ties()).toEqual(reversedToday([750], 1150));
  }, 300_000);

  it('a reconciled payment still counts', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    const p = await payment('2026-01-20', 500, b, 'processed');
    await sql`UPDATE supplier_payments SET status = 'reconciled' WHERE id = ${p}::UUID AND company_id = ${COMPANY}::UUID`;
    expect(await ties()).toEqual([650, 650, 650, 650, 650, 650]);
  }, 300_000);

  it('a bill deleted while its month is open is dated back: not listed, not excluded, and the statement is still given', async () => {
    await fresh();
    await bill('B', '2026-01-10', 1000);
    const gone = await bill('GONE', '2026-01-12', 200);
    await inTx(() => softDelete(COMPANY, 'supplier_invoice', gone, USER, { allowReversal: true }));
    expect(await ties()).toEqual([1150, 1150, 1150, 1150, 1150, 1150]);
    const data = (await fetchSupplierStatementData(COMPANY, supplier, '2027-12-31'))!;
    expect([data.transactions.length, data.excluded, data.universeTotal]).toEqual([1, [], 1]);
  }, 300_000);

  it('the statement accounts for every line: listed and excluded add up to the count taken from the documents', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    await bill('D', '2026-01-11', 100, 'draft', false);
    await payment('2026-01-20', 50, b, 'draft');
    const p = await payment('2026-02-01', 500, b, 'processed');
    const c = await credit('2026-01-31', 100, undefined, true);
    const gone = await bill('G', '2026-01-15', 200);
    await close('2026-02-28');
    await inTx(() => voidSupplierPayment(COMPANY, p, USER));
    await inTx(() => cancelCreditNote(COMPANY, c, USER, 'entered twice'));
    await inTx(() => softDelete(COMPANY, 'supplier_invoice', gone, USER, { allowReversal: true }));
    for (const asAt of ['2026-02-28', '2027-12-31']) {
      const data = (await fetchSupplierStatementData(COMPANY, supplier, asAt))!;
      expect({ asAt, universe: data.universeTotal }).toEqual({ asAt, universe: data.transactions.length + data.excluded.length });
    }
    expect((await fetchSupplierStatementData(COMPANY, supplier, '2027-12-31'))!.universeTotal).toBe(9);
  }, 300_000);

  it('every kind of line together, voided before and after the as-at date and reversed in a later month', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 1000);
    const b2 = await bill('B2', '2026-01-11', 2000);
    await payment('2026-01-12', 500, b, 'processed');
    const batch = await batchPayment('2026-01-25', 400, b2);
    await credit('2026-01-20', 100, b2, true);
    const loose = await credit('2026-01-21', 50, undefined, true);
    const later = await payment('2026-01-31', 300, b2, 'processed');
    const atOnce = await payment('2026-01-28', 200, null, 'processed');
    await inTx(() => voidSupplierPayment(COMPANY, atOnce, USER)); // month open: dated back, never paid
    expect(await ties(['2026-01-31', '2027-12-31'])).toEqual([2077.5, 2077.5]);
    await close('2026-02-28');
    await inTx(() => voidSupplierPayment(COMPANY, later, USER));
    await inTx(() => reverseBatch(COMPANY, batch, USER));
    await inTx(() => cancelCreditNote(COMPANY, loose, USER, 'entered twice'));
    expect(await ties()).toEqual(reversedToday([2077.5], 2835));
  }, 300_000);

  it('a part-applied credit note and a part-paid bill', async () => {
    await fresh();
    const b = await bill('B', '2026-01-10', 200);
    await payment('2026-01-12', 170, b, 'processed');
    await credit('2026-01-20', 100, b, true);
    expect(await ties()).toEqual([-55, -55, -55, -55, -55, -55]);
    // An older note marked 'applied' with a rest on it: its journal took all of it off, so all of it still counts.
    await sql`UPDATE credit_notes SET status = 'applied' WHERE company_id = ${COMPANY}::UUID`;
    expect(await ties()).toEqual([-55, -55, -55, -55, -55, -55]);
  }, 300_000);

  it.each(['partially_applied', 'applied'])('the unused part of a %s credit note shows as credit beside the bill still open', async (status) => {
    await fresh();
    const b = await bill('B', '2026-01-10', 200);
    await payment('2026-01-12', 170, b, 'processed');
    await credit('2026-01-20', 100, b, true);
    await bill('B2', '2026-01-21', 1000);
    await sql`UPDATE credit_notes SET status = ${status} WHERE company_id = ${COMPANY}::UUID`;
    expect(await ties()).toEqual([1095, 1095, 1095, 1095, 1095, 1095]);
    // Never only netted away: the open bill, and what stands against it, are each there to see.
    const [row] = await getSupplierStatementBalances(COMPANY, '2026-02-28');
    expect({ openBills: cents(row!.total), onAccount: cents(row!.onAccount), net: cents(row!.netBalance) }).toEqual({ openBills: 1150, onAccount: 55, net: 1095 });
    expect((await getUnappliedDocuments(COMPANY, 'ap', '2026-02-28')).map((d) => [d.kind, cents(d.amount)])).toEqual([['credit_note', 55]]);
    // The aged creditors footer counts what its rows deduct.
    const footer = await getUnappliedCreditNotes(COMPANY, 'supplier', '2026-02-28');
    expect([footer.count, cents(footer.amount), footer.sample.map((n) => cents(n.remainder))]).toEqual([1, 55, [55]]);
    const page = await get(statementRoute, { supplier_id: supplier, as_at_date: '2026-02-28' });
    expect(page.transactions.map((t) => [t.debit, t.credit])).toContainEqual([0, 115]);
  }, 300_000);
});

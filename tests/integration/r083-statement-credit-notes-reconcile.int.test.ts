/**
 * R-083 — the screen statement, the statement detail and the emailed statement
 * credit the same notes at the same amounts.
 *
 * The two screen routes counted only status = 'approved', at face value, so
 * every applied note was missing from them while the emailed statement counted
 * it. They now read the shared rule (shared/settlementPopulation) and the SQL
 * twin of creditNoteAppliedAmount. Every note goes through the real services:
 *
 *   A  230 approved, unlinked                     → credits 230
 *   B  230 linked to I1, fully applied            → credits 230
 *   C  230 linked to I2 after 1000 was paid       → applies the 150 still owed
 *   D  230 linked to I3, applied, then cancelled  → credits nothing
 *
 *   invoiced 3450 · paid 1000 · credits 610 · balance 1840, on all three
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fmtDate } from '@/lib/fmtDate';
import { cancelCreditNote } from '@/modules/accounting/services/ar/creditNoteCancelService';
import { fetchStatementData } from '@/modules/accounting/services/ar/statementEmailService';
import customerStatementRoute from '../../pages/api/accounting/customer-statement';
import customerStatementDetailRoute from '../../pages/api/accounting/customer-statement-detail';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import {
  type R083Fx, GROSS, arInvoice, callRoute, creditNote, customerPayment, inTx, seedCompany, shift, teardown,
} from './helpers/r083Fixture';

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

const TODAY = fmtDate(new Date());
let fx: R083Fx;

type Txn = { type: string; credit: number };
type Body = { transactions: Txn[]; summary: { totalInvoiced: number; totalPaid: number; totalCredits: number; balance: number } };
const noteCredits = (t: Txn[]) => t.filter((x) => x.type === 'credit_note').map((x) => Number(x.credit)).sort((a, b) => a - b);

describeIfDb('R-083 screen, detail and emailed statements credit the same notes', () => {
  beforeAll(async () => {
    assertDisposable();
    fx = await seedCompany('R83C');
    const DOC = shift(-60), DUE = shift(-30);
    const i1 = await arInvoice(fx, '-I1', DOC, DUE);
    const i2 = await arInvoice(fx, '-I2', DOC, DUE);
    const i3 = await arInvoice(fx, '-I3', DOC, DUE);
    await creditNote(fx, '-CNA', 'customer', null, shift(-30));
    await creditNote(fx, '-CNB', 'customer', i1, shift(-25));
    await customerPayment(fx, '-CP2', shift(-28), 1000, [{ invoice: i2, amount: 1000 }]);
    await creditNote(fx, '-CNC', 'customer', i2, shift(-24));
    const d = await creditNote(fx, '-CND', 'customer', i3, shift(-22));
    await inTx(fx, () => cancelCreditNote(fx.company, d, fx.user, 'R-083 reconcile'));
  }, 180000);

  afterAll(async () => {
    if (fx) await teardown(fx);
  }, 180000);

  it('all three agree: credits 610 from notes of 150, 230 and 230; the cancelled one nowhere', async () => {
    const screen = await callRoute<Body>(fx, customerStatementRoute, { customerId: fx.customer, fromDate: shift(-90), toDate: TODAY });
    const detail = await callRoute<Body>(fx, customerStatementDetailRoute, { client_id: fx.customer });
    const email = await fetchStatementData(fx.company, fx.customer, TODAY);
    const summary = { totalInvoiced: 3 * GROSS, totalPaid: 1000, totalCredits: 610, balance: 3 * GROSS - 1610 };
    expect({
      screen: [screen.summary, noteCredits(screen.transactions)],
      detail: [detail.summary, noteCredits(detail.transactions)],
      email: [email!.summary, noteCredits(email!.transactions)],
    }).toEqual({
      screen: [summary, [150, 230, 230]],
      detail: [summary, [150, 230, 230]],
      email: [summary, [150, 230, 230]],
    });
  }, 60000);

  it('the emailed statement names the cancelled note as excluded', async () => {
    const email = await fetchStatementData(fx.company, fx.customer, TODAY);
    expect(email!.excluded.map((e) => [e.reason, e.amount])).toEqual([['credit_note_not_live', 230]]);
  });
});

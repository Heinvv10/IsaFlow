/**
 * R-083 — the guards and the VAT line that ask "is this payment or credit note
 * still a document?" count a NULL status as not cancelled.
 *
 * Each of these used `status <> 'cancelled'` (or `<> ALL(...)`), which is NULL
 * for a NULL status, so the row vanished:
 *   - the soft-delete and cancel guards let an invoice with a live allocation
 *     be deleted or cancelled;
 *   - the bank-allocation unwind left the payment applied while its journal
 *     was reversed;
 *   - VAT field 2 kept a zero-rated credit note's revenue debit out of the
 *     untaxed-document fallback, overstating zero-rated supplies.
 * And an 'approved' supplier payment — still unprocessed — settles nothing, so
 * the ageing must not rewind it (the shared rule, shared/settlementPopulation).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { allocatedByLivePayments } from '@/modules/accounting/services/core/softDeleteInvoiceGuards';
import { cancelCustomerInvoice } from '@/modules/accounting/services/ar/customerInvoiceCancelService';
import { unwindBankAllocationApplication } from '@/modules/accounting/services/bank/bankAllocationUnwind';
import { getNilRatedSupplies } from '@/modules/accounting/services/reports/vat201NilRatedSupplies';
import { approveCreditNote } from '@/modules/accounting/services/ar/creditNoteApproveService';
import { postCustomerInvoiceToGL } from '@/modules/accounting/services/ar/customerPaymentAllocationService';
import { reconcileSubledger } from '@/modules/accounting/services/reconciliation/subledgerReconciliationService';
import { fetchStatementData } from '@/modules/accounting/services/ar/statementEmailService';
import customerStatementRoute from '../../pages/api/accounting/customer-statement';
import customerStatementDetailRoute from '../../pages/api/accounting/customer-statement-detail';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import {
  type R083Fx, GROSS, apBill, arInvoice, callRoute, creditNote, customerPayment, inTx, seedCompany, shift,
  supplierPayment, teardown,
} from './helpers/r083Fixture';

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

const TODAY = fmtDate(new Date());
const DOC = shift(-60);
const DUE = shift(-30);

let fx: R083Fx;
let guarded = '';
let unwound = '';
let unwoundJournal = '';

/** A zero-tax (zero-rated) customer invoice of `amount`, posted. */
async function zeroRatedInvoice(n: string, amount: number): Promise<string> {
  const id = ((await sql`
    INSERT INTO customer_invoices (company_id, client_id, customer_id, invoice_number, invoice_date,
      due_date, status, subtotal, tax_rate, tax_amount, total_amount, amount_paid, created_by)
    VALUES (${fx.company}::UUID, ${fx.customer}::UUID, ${fx.customer}::UUID, ${fx.tag + n}, ${DOC}::date,
      ${DUE}::date, 'approved', ${amount}, 0, 0, ${amount}, 0, ${fx.user}::UUID)
    RETURNING id`) as { id: string }[])[0]!.id;
  await inTx(fx, () => postCustomerInvoiceToGL(fx.company, id, fx.user));
  return id;
}

describeIfDb('R-083 guards and VAT treat a NULL status as not cancelled', () => {
  beforeAll(async () => {
    assertDisposable();
    fx = await seedCompany('R83G');
    // A draft receipt allocated to an invoice — the pending case the guards
    // exist for — whose status is then overwritten to NULL.
    guarded = await arInvoice(fx, '-ARG', DOC, DUE);
    const draft = ((await sql`
      INSERT INTO customer_payments (company_id, payment_number, client_id, payment_date, total_amount, status, created_by)
      VALUES (${fx.company}::UUID, ${fx.tag + '-CPG'}, ${fx.customer}::UUID, ${shift(-5)}::date, 300, 'draft', ${fx.user}::UUID)
      RETURNING id`) as { id: string }[])[0]!.id;
    await sql`INSERT INTO customer_payment_allocations (payment_id, invoice_id, amount_allocated)
              VALUES (${draft}::UUID, ${guarded}::UUID, 300)`;
    await sql`UPDATE customer_payments SET status = NULL WHERE id = ${draft}::UUID AND company_id = ${fx.company}::UUID`;

    // A confirmed receipt carrying a journal, overwritten to NULL.
    unwound = await arInvoice(fx, '-ARU', DOC, DUE);
    const paid = await customerPayment(fx, '-CPU', shift(-5), 400, [{ invoice: unwound, amount: 400 }]);
    unwoundJournal = ((await sql`SELECT gl_journal_entry_id AS j FROM customer_payments WHERE id = ${paid}::UUID`) as { j: string }[])[0]!.j;
    await sql`UPDATE customer_payments SET status = NULL WHERE id = ${paid}::UUID AND company_id = ${fx.company}::UUID`;
  }, 180000);

  afterAll(async () => {
    if (fx) await teardown(fx);
  }, 180000);

  it('the soft-delete guard counts the NULL-status allocation', async () => {
    expect(await allocatedByLivePayments('customer_invoice', guarded, fx.company)).toBe(300);
  });

  it('cancelling the invoice is refused while the NULL-status receipt is allocated to it', async () => {
    await expect(inTx(fx, () => cancelCustomerInvoice(fx.company, guarded, fx.user)))
      .rejects.toMatchObject({ name: 'InvoiceHasPaymentsError' });
  });

  it('unwinding the bank allocation un-applies the NULL-status receipt its journal carries', async () => {
    const r = await inTx(fx, () => unwindBankAllocationApplication(fx.company, unwoundJournal));
    const [inv] = (await sql`SELECT amount_paid::float AS paid FROM customer_invoices WHERE id = ${unwound}::UUID`) as { paid: number }[];
    expect({ cancelled: r.paymentsCancelled, unapplied: r.amountUnapplied, paid: inv!.paid })
      .toEqual({ cancelled: 1, unapplied: 400, paid: 0 });
  });

  it('the screen statements credit an APPLIED note, as the emailed statement does', async () => {
    // Not a NULL row: the screen routes filtered to 'approved' alone, so an
    // applied note never reached them. Routing them through the shared rule
    // brings it in, at what it applied: 1000 of the invoice is paid first, so
    // the 230 note applies only the 150 still owed.
    const inv = await arInvoice(fx, '-ARCN', DOC, DUE);
    await customerPayment(fx, '-CPCN', shift(-6), 1000, [{ invoice: inv, amount: 1000 }]);
    await creditNote(fx, '-CNAP', 'customer', inv, shift(-5));
    type S = { summary: { totalCredits: number } };
    const cs = await callRoute<S>(fx, customerStatementRoute, { customerId: fx.customer, fromDate: shift(-90), toDate: TODAY });
    const csd = await callRoute<S>(fx, customerStatementDetailRoute, { client_id: fx.customer });
    const email = await fetchStatementData(fx.company, fx.customer, TODAY);
    expect([cs.summary.totalCredits, csd.summary.totalCredits, email!.summary.totalCredits]).toEqual([150, 150, 150]);
  }, 60000);

  it('VAT field 2 nets a NULL-status zero-rated credit note off the zero-rated supply', async () => {
    const period = await seedCompany('R83V');
    const saved = fx;
    fx = period;
    try {
      const inv = await zeroRatedInvoice('-ZR', 1000);
      const cn = ((await sql`
        INSERT INTO credit_notes (company_id, type, client_id, customer_invoice_id, credit_note_number, credit_date,
          subtotal, tax_amount, total_amount, status, created_by, applied_amount)
        VALUES (${fx.company}::UUID, 'customer', ${fx.customer}::UUID, ${inv}::UUID, ${fx.tag + '-ZCN'}, ${DOC}::date,
          200, 0, 200, 'draft', ${fx.user}::UUID, 0)
        RETURNING id`) as { id: string }[])[0]!.id;
      await inTx(fx, () => approveCreditNote(fx.company, cn, fx.user));
      await sql`UPDATE credit_notes SET status = NULL WHERE id = ${cn}::UUID AND company_id = ${fx.company}::UUID`;
      const nil = await getNilRatedSupplies(fx.company, shift(-90), TODAY);
      expect(nil.zeroRated).toBe(800);
    } finally {
      fx = saved;
      await teardown(period);
    }
  }, 120000);
});

describeIfDb('R-083 an approved (unprocessed) supplier payment settles nothing', () => {
  let ap: R083Fx;
  beforeAll(async () => {
    assertDisposable();
    ap = await seedCompany('R83A');
    const bill = await apBill(ap, '-APX', DOC, DUE);
    await supplierPayment(ap, '-SP1', shift(-50), 600, [{ invoice: bill, amount: 600 }]);
    await supplierPayment(ap, '-SP2', shift(-20), 400, [{ invoice: bill, amount: 400 }], true);
  }, 180000);

  afterAll(async () => {
    if (ap) await teardown(ap);
  }, 180000);

  it('the ageing ties to the payable control at a date before the approved payment', async () => {
    const got: unknown[] = [];
    for (const asAt of [shift(-30), TODAY]) {
      const r = await inTx(ap, () => reconcileSubledger(ap.company, 'ap', asAt));
      got.push({ asAt, aged: r.agedTotal, control: r.controlAccountBalance });
    }
    expect(got).toEqual([
      { asAt: shift(-30), aged: GROSS - 600, control: GROSS - 600 },
      { asAt: TODAY, aged: GROSS - 600, control: GROSS - 600 },
    ]);
  }, 60000);
});

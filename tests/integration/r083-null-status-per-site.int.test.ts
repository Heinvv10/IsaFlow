/**
 * R-083 — the sites r083-null-status-funds-population cannot reach with its
 * shapes, each pinned on its own, so a mutation of any one goes red:
 *
 *   - unallocated NULL-status credit notes: the AR subledger carries the
 *     customer's, the supplier statement balances net the supplier's;
 *   - NULL-status cash whose customer / supplier has since been soft-deleted:
 *     the unapplied reports' unattributed streams;
 *   - the customer-statements list, the supplier ledger report and the
 *     customer ledger's OPENING balance;
 *   - the bank-allocation unwind on the supplier side.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { getARSubledger } from '@/modules/accounting/services/ar/arSubledgerService';
import { getSupplierStatementBalances } from '@/modules/accounting/services/ap/supplierStatementBalancesService';
import { getUnappliedReceipts } from '@/modules/accounting/services/ar/unappliedReceiptService';
import { getUnappliedPayments } from '@/modules/accounting/services/ap/unappliedPaymentService';
import { getCustomerLedger } from '@/modules/accounting/services/ar/customerLedgerService';
import { unwindBankAllocationApplication } from '@/modules/accounting/services/bank/bankAllocationUnwind';
import customerStatementsRoute from '../../pages/api/accounting/customer-statements';
import supplierLedgerRoute from '../../pages/api/accounting/reports-supplier-ledger';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import {
  type R083Fx, GROSS, apBill, arInvoice, callRoute, creditNote, customerPayment, inTx, seedCompany, shift,
  supplierPayment, teardown,
} from './helpers/r083Fixture';

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

const TODAY = fmtDate(new Date());
const SETTLED = shift(-20);

let fx: R083Fx;
let goneCustomer = '';
let goneSupplier = '';
let supplierJournal = '';

describeIfDb('R-083 per-site: a NULL status counts at every remaining reader', () => {
  beforeAll(async () => {
    assertDisposable();
    fx = await seedCompany('R83S');
    const DOC = shift(-60), DUE = shift(-30);
    const inv = await arInvoice(fx, '-ARI', DOC, DUE);
    await customerPayment(fx, '-CP1', SETTLED, 400, [{ invoice: inv, amount: 400 }]);
    await creditNote(fx, '-UCN', 'customer', null, SETTLED);
    const bill = await apBill(fx, '-APB', DOC, DUE);
    const sp = await supplierPayment(fx, '-SP1', SETTLED, 400, [{ invoice: bill, amount: 400 }]);
    supplierJournal = ((await sql`SELECT gl_journal_entry_id AS j FROM supplier_payments WHERE id = ${sp}::UUID`) as { j: string }[])[0]!.j;
    await creditNote(fx, '-USN', 'supplier', null, SETTLED);

    // Cash from a customer and a supplier who are then soft-deleted: the
    // receipts are real, so the reports carry them as unattributed.
    const live = { customer: fx.customer, supplier: fx.supplier };
    goneCustomer = ((await sql`INSERT INTO customers (company_id, name) VALUES (${fx.company}::UUID, ${'gone ' + fx.tag}) RETURNING id`) as { id: string }[])[0]!.id;
    goneSupplier = ((await sql`INSERT INTO suppliers (company_id, name) VALUES (${fx.company}::UUID, ${'gone ' + fx.tag}) RETURNING id`) as { id: string }[])[0]!.id;
    fx.customer = goneCustomer;
    fx.supplier = goneSupplier;
    await customerPayment(fx, '-CP2', SETTLED, 100, []);
    await supplierPayment(fx, '-SP2', SETTLED, 100, []);
    fx.customer = live.customer;
    fx.supplier = live.supplier;
    await sql`UPDATE customers SET deleted_at = NOW() WHERE id = ${goneCustomer}::UUID AND company_id = ${fx.company}::UUID`;
    await sql`UPDATE suppliers SET deleted_at = NOW() WHERE id = ${goneSupplier}::UUID AND company_id = ${fx.company}::UUID`;

    await sql`UPDATE customer_payments SET status = NULL WHERE company_id = ${fx.company}::UUID`;
    await sql`UPDATE supplier_payments SET status = NULL WHERE company_id = ${fx.company}::UUID`;
    await sql`UPDATE credit_notes SET status = NULL WHERE company_id = ${fx.company}::UUID`;
    // An 'applied' note whose invoice link is gone — the shape isaflow_dev
    // carries 37 of (supplier seed rows). Its credit already sits in some
    // invoice's amount_paid, so it is NOT unallocated credit.
    await sql`
      INSERT INTO credit_notes (company_id, type, client_id, credit_note_number, credit_date,
        subtotal, tax_amount, total_amount, status, created_by, applied_amount)
      VALUES (${fx.company}::UUID, 'customer', ${fx.customer}::UUID, ${fx.tag + '-LOST'}, ${SETTLED}::date,
        200, 30, 230, 'applied', ${fx.user}::UUID, 230)`;
  }, 180000);

  afterAll(async () => {
    if (fx) await teardown(fx);
  }, 180000);

  it('AR subledger: the unallocated NULL-status note is carried, negative; an applied one is not', async () => {
    const s = await getARSubledger(fx.company, TODAY);
    expect(s.creditNotes.map((d) => d.balance)).toEqual([-230]);
  });

  it('AP statement balances: the unlinked NULL-status supplier note is on-account credit', async () => {
    const b = (await getSupplierStatementBalances(fx.company, TODAY)).find((r) => r.entityId === fx.supplier);
    expect({ onAccount: b!.onAccount, net: b!.netBalance }).toEqual({ onAccount: 230, net: GROSS - 400 - 230 });
  });

  it('unapplied reports: the NULL-status cash of a deleted customer / supplier is unattributed', async () => {
    const ar = await getUnappliedReceipts(fx.company, { asAt: TODAY, limit: 50 });
    const ap = await getUnappliedPayments(fx.company, { asAt: TODAY, limit: 50 });
    expect({
      ar: [ar.unattributed.length, ar.totalUnattributed, ar.universeTotal],
      ap: [ap.unattributed.length, ap.totalUnattributed, ap.universeTotal],
    }).toEqual({ ar: [1, 100, 1], ap: [1, 100, 1] });
  });

  it('customer-statements list: the NULL-status receipt is paid', async () => {
    const body = await callRoute<{ customers: { client_id: string; total_paid: number }[] }>(fx, customerStatementsRoute, {});
    expect(body.customers.find((c) => c.client_id === fx.customer)?.total_paid).toBe(400);
  });

  it('supplier ledger report: the NULL-status payment is on it', async () => {
    const body = await callRoute<{ transactions: { type: string; credit: number }[] }>(fx, supplierLedgerRoute, { supplierId: fx.supplier });
    expect(body.transactions.filter((t) => t.type === 'payment').map((t) => t.credit)).toEqual([400]);
  });

  it('customer ledger: the opening balance nets the NULL-status receipt and note', async () => {
    const l = await getCustomerLedger(fx.company, fx.customer, { dateFrom: shift(-10) });
    // The ledger credits every live note, the unlinked 'applied' one too.
    expect(l!.openingBalance).toBe(GROSS - 400 - 230 - 230);
  });

  it('bank-allocation unwind: the NULL-status supplier payment on the journal is un-applied', async () => {
    const r = await inTx(fx, () => unwindBankAllocationApplication(fx.company, supplierJournal));
    expect({ cancelled: r.paymentsCancelled, unapplied: r.amountUnapplied }).toEqual({ cancelled: 1, unapplied: 400 });
  });
});

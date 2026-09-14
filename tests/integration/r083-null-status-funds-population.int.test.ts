/**
 * R-083 — a payment or credit note whose status is NULL is in force on every
 * surface that reports what it settled, and every one of them agrees.
 *
 * `status` is nullable on customer_payments, supplier_payments and
 * credit_notes. The bare `status NOT IN (...)` / `<> 'cancelled'` is NULL for a
 * NULL status, and a WHERE drops the row: the ageing stopped rewinding it, the
 * cash reports stopped seeing it, the statements excluded it. The rule now
 * lives in shared/settlementPopulation, and NULL reads as in force — the
 * convention documentPopulation already applies to a NULL invoice.
 *
 * Every row is driven through the real posting services, then its status is
 * set to NULL — the one step no service takes. Each side carries:
 *   A   1150 open
 *   PN  1150, receipt/payment 400 on −20            → status NULL
 *   CN  1150, linked credit note 230 on −20         → status NULL
 *   U   receipt/payment 100 on −20, unallocated     → status NULL
 *
 *   −45 (before the settlements): 3450 on the ageing, the subledger and control
 *   today: ageing 2820; control 2720 — U's 100 is unapplied cash, named
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { reconcileSubledger } from '@/modules/accounting/services/reconciliation/subledgerReconciliationService';
import { fetchStatementData } from '@/modules/accounting/services/ar/statementEmailService';
import { fetchSupplierStatementData } from '@/modules/accounting/services/ap/supplierStatementService';
import { getSupplierStatementBalances } from '@/modules/accounting/services/ap/supplierStatementBalancesService';
import { getCustomerLedger } from '@/modules/accounting/services/ar/customerLedgerService';
import { getUnappliedReceipts } from '@/modules/accounting/services/ar/unappliedReceiptService';
import { getUnappliedReceiptOrigins } from '@/modules/accounting/services/ar/unappliedReceiptOrigin';
import { getUnappliedPayments } from '@/modules/accounting/services/ap/unappliedPaymentService';
import customerStatementRoute from '../../pages/api/accounting/customer-statement';
import customerStatementDetailRoute from '../../pages/api/accounting/customer-statement-detail';
import supplierStatementDetailRoute from '../../pages/api/accounting/supplier-statement-detail';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import {
  type R083Fx, GROSS, apBill, arInvoice, callRoute, creditNote, customerPayment, inTx, seedCompany, shift,
  supplierPayment, teardown,
} from './helpers/r083Fixture';

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

const TODAY = fmtDate(new Date());
const PAST = shift(-45);
const SETTLED = shift(-20);
const OPEN_TODAY = GROSS + (GROSS - 400) + (GROSS - 230);

let fx: R083Fx;
type Summary = { summary: { totalPaid: number; totalCredits?: number; totalReturns?: number; balance: number } };

describeIfDb('R-083 a NULL-status payment or credit note is in force everywhere', () => {
  beforeAll(async () => {
    assertDisposable();
    fx = await seedCompany('R83');
    const DOC = shift(-60), DUE = shift(-30);
    await arInvoice(fx, '-ARA', DOC, DUE);
    const arPN = await arInvoice(fx, '-ARPN', DOC, DUE);
    const arCN = await arInvoice(fx, '-ARCN', DOC, DUE);
    await customerPayment(fx, '-CPN', SETTLED, 400, [{ invoice: arPN, amount: 400 }]);
    await customerPayment(fx, '-CPU', SETTLED, 100, []);
    await creditNote(fx, '-CNA', 'customer', arCN, SETTLED);
    await apBill(fx, '-APA', DOC, DUE);
    const apPN = await apBill(fx, '-APPN', DOC, DUE);
    const apCN = await apBill(fx, '-APCN', DOC, DUE);
    await supplierPayment(fx, '-SPN', SETTLED, 400, [{ invoice: apPN, amount: 400 }]);
    await supplierPayment(fx, '-SPU', SETTLED, 100, []);
    await creditNote(fx, '-CNP', 'supplier', apCN, SETTLED);
    await sql`UPDATE customer_payments SET status = NULL WHERE company_id = ${fx.company}::UUID`;
    await sql`UPDATE supplier_payments SET status = NULL WHERE company_id = ${fx.company}::UUID`;
    await sql`UPDATE credit_notes SET status = NULL WHERE company_id = ${fx.company}::UUID`;
  }, 180000);

  afterAll(async () => {
    if (fx) await teardown(fx);
  }, 180000);

  it('the premise: six NULL-status rows, each posted and applied by the real services', async () => {
    const [r] = (await sql`
      SELECT (SELECT COUNT(*)::INT FROM customer_payments WHERE company_id = ${fx.company}::UUID
              AND status IS NULL AND gl_journal_entry_id IS NOT NULL) AS cp,
             (SELECT COUNT(*)::INT FROM supplier_payments WHERE company_id = ${fx.company}::UUID
              AND status IS NULL AND gl_journal_entry_id IS NOT NULL) AS sp,
             (SELECT COUNT(*)::INT FROM credit_notes WHERE company_id = ${fx.company}::UUID
              AND status IS NULL AND applied_amount = 230) AS cn
    `) as { cp: number; sp: number; cn: number }[];
    expect(r).toEqual({ cp: 2, sp: 2, cn: 2 });
  });

  for (const side of ['ar', 'ap'] as const) {
    it(`${side.toUpperCase()}: ageing, subledger and control tie before and after the settlements`, async () => {
      const got: unknown[] = [];
      for (const asAt of [PAST, TODAY]) {
        const r = await inTx(fx, () => reconcileSubledger(fx.company, side, asAt));
        got.push({ asAt, aged: r.agedTotal, subledger: r.subledgerTotal, control: r.controlAccountBalance,
          unexplained: r.unexplainedDifference });
      }
      expect(got).toEqual([
        { asAt: PAST, aged: 3 * GROSS, subledger: 3 * GROSS, control: 3 * GROSS, unexplained: 0 },
        { asAt: TODAY, aged: OPEN_TODAY, subledger: OPEN_TODAY, control: OPEN_TODAY - 100, unexplained: 0 },
      ]);
    }, 120000);
  }

  it('AR: the emailed statement counts both receipts and the note, and excludes nothing', async () => {
    const s = await fetchStatementData(fx.company, fx.customer, TODAY);
    expect({ excluded: s!.excluded, summary: s!.summary }).toEqual({
      excluded: [],
      summary: { totalInvoiced: 3 * GROSS, totalPaid: 500, totalCredits: 230, balance: 3 * GROSS - 730 },
    });
  });

  it('AP: the supplier statement counts both payments and the note, and excludes nothing', async () => {
    const s = await fetchSupplierStatementData(fx.company, fx.supplier, TODAY);
    expect({ excluded: s!.excluded, summary: s!.summary }).toEqual({
      excluded: [],
      summary: { totalInvoiced: 3 * GROSS, totalPaid: 500, totalCredits: 230, balance: 3 * GROSS - 730 },
    });
  });

  it('the screen statements count them too', async () => {
    const cs = await callRoute<Summary>(fx, customerStatementRoute, { customerId: fx.customer, fromDate: shift(-90), toDate: TODAY });
    const csd = await callRoute<Summary>(fx, customerStatementDetailRoute, { client_id: fx.customer });
    const ssd = await callRoute<Summary>(fx, supplierStatementDetailRoute, { supplier_id: fx.supplier, as_at_date: TODAY });
    expect([cs.summary, csd.summary, ssd.summary]).toEqual([
      { totalInvoiced: 3 * GROSS, totalPaid: 500, totalCredits: 230, balance: 3 * GROSS - 730 },
      { totalInvoiced: 3 * GROSS, totalPaid: 500, totalCredits: 230, balance: 3 * GROSS - 730 },
      { totalInvoiced: 3 * GROSS, totalPaid: 500, totalReturns: 230, balance: 3 * GROSS - 730 },
    ]);
  }, 60000);

  it('AP: the unallocated NULL payment is on-account funds on the statement balances', async () => {
    const [b] = await getSupplierStatementBalances(fx.company, TODAY);
    expect({ onAccount: b!.onAccount, net: b!.netBalance }).toEqual({ onAccount: 100, net: OPEN_TODAY - 100 });
  });

  it('AR: the customer ledger carries both receipts and the note', async () => {
    const l = await getCustomerLedger(fx.company, fx.customer);
    const credits = l!.transactions.filter((t) => t.type !== 'invoice').map((t) => t.credit).sort((a, b) => a - b);
    expect({ credits, closing: l!.closingBalance }).toEqual({ credits: [100, 230, 400], closing: 3 * GROSS - 730 });
  });

  it('the unapplied-cash reports see the unallocated NULL receipt and payment', async () => {
    const ar = await getUnappliedReceipts(fx.company, { asAt: TODAY, limit: 50 });
    const ap = await getUnappliedPayments(fx.company, { asAt: TODAY, limit: 50 });
    const origin = await getUnappliedReceiptOrigins(fx.company, TODAY);
    expect({ ar: [ar.rows.length, ar.totalUnapplied], ap: [ap.rows.length, ap.totalUnapplied], origin: origin.total })
      .toEqual({ ar: [1, 100], ap: [1, 100], origin: { receipts: 1, unapplied: 100 } });
  });
});

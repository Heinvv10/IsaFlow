/**
 * R-083 — an 'approved' supplier payment has settled nothing, and every AP
 * surface says so identically: the ageing (today and as at a past date), the
 * AP subledger, the payable control account, supplier-statement-detail, the
 * statement balances and the emailed supplier statement.
 *
 * approveSupplierPayment and approveBatch only move the status; the AP/bank
 * journal and the bill's amount_paid move in processSupplierPayment and the
 * batch process step (and the bank paths insert straight at 'processed'). So
 * an approved payment is on no ledger — the shared rule
 * (shared/settlementPopulation) treats it as not in force. The ageing's rewind,
 * statement-detail and the balances used to count it; the emailed statement and
 * the unapplied-payments report already did not.
 *
 *   bill X 1150 raised −60 · P1 600 processed −50 · P2 400 approved −20 (on X)
 *   · P3 100 approved −20 (unallocated)
 *   truth, as at −30 and today: 550 owed; 600 paid; nothing on account
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { reconcileSubledger } from '@/modules/accounting/services/reconciliation/subledgerReconciliationService';
import { getSupplierStatementBalances } from '@/modules/accounting/services/ap/supplierStatementBalancesService';
import { fetchSupplierStatementData } from '@/modules/accounting/services/ap/supplierStatementService';
import supplierStatementDetailRoute from '../../pages/api/accounting/supplier-statement-detail';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import {
  type R083Fx, GROSS, apBill, callRoute, inTx, seedCompany, shift, supplierPayment, teardown,
} from './helpers/r083Fixture';

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

const TODAY = fmtDate(new Date());
const PAST = shift(-30);
const OWED = GROSS - 600;

let fx: R083Fx;

describeIfDb('R-083 an approved (unprocessed) supplier payment reconciles as unpaid everywhere', () => {
  beforeAll(async () => {
    assertDisposable();
    fx = await seedCompany('R83A');
    const bill = await apBill(fx, '-APX', shift(-60), shift(-30));
    await supplierPayment(fx, '-SP1', shift(-50), 600, [{ invoice: bill, amount: 600 }]);
    await supplierPayment(fx, '-SP2', shift(-20), 400, [{ invoice: bill, amount: 400 }], true);
    await supplierPayment(fx, '-SP3', shift(-20), 100, [], true);
  }, 180000);

  afterAll(async () => {
    if (fx) await teardown(fx);
  }, 180000);

  it('the premise: approval posted nothing — no journal, no amount_paid', async () => {
    const rows = (await sql`
      SELECT sp.payment_number AS n, sp.status, sp.gl_journal_entry_id AS je
      FROM supplier_payments sp WHERE sp.company_id = ${fx.company}::UUID ORDER BY sp.payment_number
    `) as { n: string; status: string; je: string | null }[];
    const [bill] = (await sql`SELECT amount_paid::float AS paid FROM supplier_invoices WHERE company_id = ${fx.company}::UUID`) as { paid: number }[];
    expect({ rows: rows.map((r) => [r.n.slice(-4), r.status, r.je !== null]), paid: bill!.paid }).toEqual({
      rows: [['-SP1', 'processed', true], ['-SP2', 'approved', false], ['-SP3', 'approved', false]],
      paid: 600,
    });
  });

  it('every surface reads 550 owed and 600 paid, as at −30 and today', async () => {
    type Detail = { summary: { totalPaid: number; balance: number } };
    const got: Record<string, unknown> = {};
    for (const asAt of [PAST, TODAY]) {
      const r = await inTx(fx, () => reconcileSubledger(fx.company, 'ap', asAt));
      const detail = await callRoute<Detail>(fx, supplierStatementDetailRoute, { supplier_id: fx.supplier, as_at_date: asAt });
      const [bal] = await getSupplierStatementBalances(fx.company, asAt);
      const email = await fetchSupplierStatementData(fx.company, fx.supplier, asAt);
      got[asAt] = {
        aged: r.agedTotal, subledger: r.subledgerTotal, control: r.controlAccountBalance,
        detail: [detail.summary.totalPaid, detail.summary.balance],
        balances: [bal!.total, bal!.onAccount, bal!.netBalance],
        email: [email!.summary.totalPaid, email!.summary.balance],
      };
    }
    const truth = {
      aged: OWED, subledger: OWED, control: OWED,
      detail: [600, OWED], balances: [OWED, 0, OWED], email: [600, OWED],
    };
    expect(got).toEqual({ [PAST]: truth, [TODAY]: truth });
  }, 120000);

  it('the emailed statement names the two approved payments instead of dropping them', async () => {
    const email = await fetchSupplierStatementData(fx.company, fx.supplier, TODAY);
    expect(email!.excluded.map((e) => [e.reason, e.amount]).sort()).toEqual([
      ['payment_not_processed', 100], ['payment_not_processed', 400],
    ]);
  });
});

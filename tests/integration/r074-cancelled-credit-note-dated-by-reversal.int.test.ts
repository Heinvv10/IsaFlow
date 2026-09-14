/**
 * R-074 — a credit note cancelled since the as-at date is in force on that date
 * exactly when the GENERAL LEDGER says it was, and not on the day it is
 * reversed.
 *
 * Driven through the real approve and cancel services, which is what R-074's
 * own measurement did not do: it seeded a cancelled note that still carried its
 * applied_amount, but cancelCreditNote zeroes that column, so the cancelled leg
 * of the shared rewind (-cn.applied_amount) was always 0 for a real
 * cancellation. Cancel now copies the figure to cancelled_applied_amount
 * (migration 717), which only the rewind reads. And the cancellation's ledger
 * date is not cancelled_at:
 * reverseJournalEntry dates the reversal to the ORIGINAL entry while that
 * period is open (the note never happened), and to the cancel day once it is
 * closed. Each side carries:
 *
 *   K  1150, credit note 230 on −50 (closed period), cancelled today → the
 *      reversal is dated TODAY, so the note was in force −50 .. yesterday
 *   O  1150, credit note 230 on −20 (open period), cancelled today → the
 *      reversal is dated −20, so the note was never in force on any date
 *
 *   truth: −55 2300 · −45 2070 · −20 2070 · −1 2070 · today 2300
 *
 * Today is the cancel day for K: a reversal dated ON the as-at date has
 * happened by the end of it, the same end-of-day rule as payment_date.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { cancelCreditNote } from '@/modules/accounting/services/ar/creditNoteCancelService';
import { getARAging } from '@/modules/accounting/services/ar/arAgingService';
import { getAPAging } from '@/modules/accounting/services/ap/apAgingService';
import { reconcileSubledger } from '@/modules/accounting/services/reconciliation/subledgerReconciliationService';
import arAgingRoute from '../../pages/api/accounting/reports-ar-aging';
import apAgingRoute from '../../pages/api/accounting/reports-ap-aging';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import {
  type R083Fx, GROSS, apBill, arInvoice, callRoute, creditNote, inTx, seedCompany, shift, teardown,
} from './helpers/r083Fixture';

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

const TODAY = fmtDate(new Date());
const TRUTH: Record<string, number> = {
  [shift(-55)]: 2 * GROSS,
  [shift(-45)]: 2 * GROSS - 230,
  [shift(-20)]: 2 * GROSS - 230,
  [shift(-1)]: 2 * GROSS - 230,
  [TODAY]: 2 * GROSS,
};

let fx: R083Fx;
const notes: string[] = [];

type RouteBody = { summary: { total: number }[] };
const round = (n: number) => Math.round(n * 100) / 100;

describeIfDb('R-074 a cancelled credit note is in force exactly while the GL carries it', () => {
  beforeAll(async () => {
    assertDisposable();
    fx = await seedCompany('R74', [
      { start: shift(-400), end: shift(-35), status: 'open' },
      { start: shift(-34), end: shift(400), status: 'open' },
    ]);
    const DOC = shift(-60), DUE = shift(-30);
    const arK = await arInvoice(fx, '-ARK', DOC, DUE);
    const arO = await arInvoice(fx, '-ARO', DOC, DUE);
    const apK = await apBill(fx, '-APK', DOC, DUE);
    const apO = await apBill(fx, '-APO', DOC, DUE);
    const cnArK = await creditNote(fx, '-CAK', 'customer', arK, shift(-50));
    const cnApK = await creditNote(fx, '-CPK', 'supplier', apK, shift(-50));
    const cnArO = await creditNote(fx, '-CAO', 'customer', arO, shift(-20));
    const cnApO = await creditNote(fx, '-CPO', 'supplier', apO, shift(-20));
    notes.push(cnArK, cnApK, cnArO, cnApO);
    // K's period closes before it is cancelled, so its reversal lands today.
    await sql`UPDATE fiscal_periods SET status = 'closed'
              WHERE company_id = ${fx.company}::UUID AND period_number = 1`;
    for (const id of notes) await inTx(fx, () => cancelCreditNote(fx.company, id, fx.user, 'R-074'));
  }, 180000);

  afterAll(async () => {
    if (fx) await teardown(fx);
  }, 180000);

  it('the premise: real cancellations, one reversal today and one on the original date', async () => {
    const rows = (await sql`
      SELECT cn.credit_note_number AS n, cn.status, cn.applied_amount::float AS applied,
             cn.cancelled_applied_amount::float AS was_applied,
             rev.entry_date AS reversed_on
      FROM credit_notes cn
      JOIN gl_journal_entries rev ON rev.reversal_of_id = cn.gl_journal_entry_id AND rev.company_id = cn.company_id
      WHERE cn.company_id = ${fx.company}::UUID ORDER BY cn.credit_note_number
    `) as { n: string; status: string; applied: number; was_applied: number; reversed_on: Date | string }[];
    expect(rows.map((r) => [r.n.slice(-4), r.status, r.applied, r.was_applied, fmtDate(new Date(r.reversed_on))])).toEqual([
      ['-CAK', 'cancelled', 0, 230, TODAY],
      ['-CAO', 'cancelled', 0, 230, shift(-20)],
      ['-CPK', 'cancelled', 0, 230, TODAY],
      ['-CPO', 'cancelled', 0, 230, shift(-20)],
    ]);
  });

  for (const side of ['ar', 'ap'] as const) {
    it(`${side.toUpperCase()}: service, route, subledger and control all read the truth on every date`, async () => {
      const got: Record<string, Record<string, number>> = {};
      const want: Record<string, Record<string, number>> = {};
      for (const [asAt, truth] of Object.entries(TRUTH)) {
        const buckets = side === 'ar' ? await getARAging(fx.company, asAt) : await getAPAging(fx.company, asAt);
        const body = await callRoute<RouteBody>(fx, side === 'ar' ? arAgingRoute : apAgingRoute, { as_at_date: asAt });
        const r = await inTx(fx, () => reconcileSubledger(fx.company, side, asAt));
        got[asAt] = {
          service: round(buckets.reduce((s, b) => s + b.total + (b.disputed ?? 0), 0)),
          route: round(body.summary.reduce((s, b) => s + Number(b.total), 0)),
          subledger: round(r.subledgerTotal),
          control: round(r.controlAccountBalance),
        };
        want[asAt] = { service: truth, route: truth, subledger: truth, control: truth };
      }
      expect(got).toEqual(want);
    }, 180000);
  }
});

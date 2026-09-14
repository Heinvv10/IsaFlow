/**
 * R-084 — reconcile_subledger names NOTHING false on books that tie, for every
 * journal type that settles or reverses a document.
 *
 * Measured on master before the fix, on books where subledger, control account
 * and ageing agree: a voided payment gave posting_with_no_document -400 plus
 * unexplained +400 (AR direct, AP direct, the AR bank path); an AP batch
 * payment gave a false +400/-400 pair; a cancelled linked credit note gave a
 * false +230/-230 pair; an unlinked supplier credit note left 230 unexplained.
 *
 * Every document is driven through the real services (r084Fixture). Each side
 * carries, besides a plain open document:
 *   V1   paid 400, then voided by voidPaymentDocument (allocations deleted)
 *   V2   paid 400, then cancelled by cancelCustomerPayment / voidSupplierPayment
 *        (allocations KEPT on the cancelled payment)
 *   VB   AR: a bank receipt of 400 applied by the customer's strategy, voided
 *        through its bank line
 *   B    AP: a batch payment of 400; B2 a batch of two payments over three bills
 *   MA   one payment of 800 applied 400 to each of two documents
 *   CNX  credit-noted 230 (linked), then the note cancelled
 *   CNU  an unlinked credit note of 230, approved; CNUX the same, cancelled
 *   IX   posted, then the document itself cancelled
 * At a date before any settlement, one after them (the reversals are dated
 * with the originals, so they are in force there too) and today, the control
 * bridge is EMPTY, the difference and the residual are 0, and the only
 * aged-bridge item is the unallocated credit note the aged report cannot bucket.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reconcileSubledger } from '@/modules/accounting/services/reconciliation/subledgerReconciliationService';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import {
  GROSS, PAST, MID, TODAY, newBooks, type R084Books, seedCompany, cleanup, inTx, arDoc, apDoc, receipt, payment, creditNote,
  cancelNote, voidDoc, cancelReceipt, voidPayment, cancelInvoice, cancelBill, bankReceipt, batch,
} from './helpers/r084Fixture';

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;
const b = newBooks();
const nb = newBooks();
const ids: Record<string, string> = {};

describeIfDb('R-084 reconcile_subledger on every settling and reversing journal type', () => {
  beforeAll(async () => {
    assertDisposable();
    await seedCompany(b);

    // AR
    await arDoc(b, '-AR-A');
    const v1 = await arDoc(b, '-AR-V1');
    await voidDoc(b, 'customer', await receipt(b, '-CP-V1', 400, [[v1, 400]]));
    const v2 = await arDoc(b, '-AR-V2');
    await cancelReceipt(b, await receipt(b, '-CP-V2', 400, [[v2, 400]]));
    await arDoc(b, '-AR-VB', b.bankCustomer);
    await voidDoc(b, 'customer', await bankReceipt(b, 400));
    const ma1 = await arDoc(b, '-AR-MA1');
    const ma2 = await arDoc(b, '-AR-MA2');
    await receipt(b, '-CP-MA', 800, [[ma1, 400], [ma2, 400]]);
    await cancelNote(b, await creditNote(b, '-CN-ARX', 'customer', await arDoc(b, '-AR-CNX')));
    ids.arCnu = await creditNote(b, '-CN-ARU', 'customer', null);
    await cancelNote(b, await creditNote(b, '-CN-ARUX', 'customer', null));
    await cancelInvoice(b, await arDoc(b, '-AR-IX'));

    // AP
    await apDoc(b, '-AP-A');
    const p1 = await apDoc(b, '-AP-V1');
    await voidDoc(b, 'supplier', await payment(b, '-SP-V1', 400, [[p1, 400]]));
    const p2 = await apDoc(b, '-AP-V2');
    await voidPayment(b, await payment(b, '-SP-V2', 400, [[p2, 400]]));
    await batch(b, [[[await apDoc(b, '-AP-B'), 400]]]);
    const b2a = await apDoc(b, '-AP-B2A');
    const b2b = await apDoc(b, '-AP-B2B');
    const b2c = await apDoc(b, '-AP-B2C');
    await batch(b, [[[b2a, 400], [b2b, 300]], [[b2c, 200]]]);
    const pma1 = await apDoc(b, '-AP-MA1');
    const pma2 = await apDoc(b, '-AP-MA2');
    await payment(b, '-SP-MA', 800, [[pma1, 400], [pma2, 400]]);
    await cancelNote(b, await creditNote(b, '-CN-APX', 'supplier', await apDoc(b, '-AP-CNX')));
    ids.apCnu = await creditNote(b, '-CN-APU', 'supplier', null);
    await cancelNote(b, await creditNote(b, '-CN-APUX', 'supplier', null));
    await cancelBill(b, await apDoc(b, '-AP-IX'));
  }, 300000);

  afterAll(async () => { await cleanup(b); }, 180000);

  it('the premise: every voided or cancelled document still names its original journal', async () => {
    const { sql } = await import('@/lib/neon');
    const [r] = (await sql`
      SELECT (SELECT COUNT(*)::INT FROM customer_payments WHERE company_id = ${b.company}::UUID
              AND status = 'cancelled' AND gl_journal_entry_id IS NOT NULL) AS receipts,
             (SELECT COUNT(*)::INT FROM supplier_payments WHERE company_id = ${b.company}::UUID
              AND status = 'cancelled' AND gl_journal_entry_id IS NOT NULL) AS payments,
             (SELECT COUNT(*)::INT FROM credit_notes WHERE company_id = ${b.company}::UUID
              AND status = 'cancelled' AND gl_journal_entry_id IS NOT NULL) AS notes,
             (SELECT COUNT(*)::INT FROM supplier_payments WHERE company_id = ${b.company}::UUID
              AND batch_id IS NOT NULL AND status = 'processed' AND gl_journal_entry_id IS NULL) AS batched
    `) as Record<string, number>[];
    expect(r).toEqual({ receipts: 3, payments: 2, notes: 4, batched: 3 });
  });

  // AR: A V1 V2 VB CNX MA1 MA2 at the past date; after the settlements MA is
  // 400 down on each and the unlinked note is in the subledger at -230.
  // AP: A V1 V2 B B2A B2B B2C MA1 MA2 CNX; after the settlements B -400,
  // B2 -900, MA -800, and the unlinked supplier note at -230.
  const CASES = [
    { role: 'ar' as const, asAt: PAST, open: 7 * GROSS, credit: 0 },
    { role: 'ar' as const, asAt: MID, open: 7 * GROSS - 800 - 230, credit: -230 },
    { role: 'ar' as const, asAt: TODAY, open: 7 * GROSS - 800 - 230, credit: -230 },
    { role: 'ap' as const, asAt: PAST, open: 10 * GROSS, credit: 0 },
    { role: 'ap' as const, asAt: MID, open: 10 * GROSS - 400 - 900 - 800 - 230, credit: -230 },
    { role: 'ap' as const, asAt: TODAY, open: 10 * GROSS - 400 - 900 - 800 - 230, credit: -230 },
  ];

  for (const c of CASES) {
    const when = c.asAt === TODAY ? 'today' : c.asAt === MID ? 'a date after the settlements' : 'a date before them';
    it(`${c.role.toUpperCase()} at ${when}: nothing is named on the control bridge`, async () => {
      const r = await inTx(b, () => reconcileSubledger(b.company, c.role, c.asAt));
      const aged = r.reconcilingItems.filter((i) => i.bridge === 'aged_to_subledger');
      // Printed whole on failure, so a red run says WHICH item is false.
      expect({
        subledger: r.subledgerTotal, control: r.controlAccountBalance, aged: r.agedTotal,
        difference: r.difference, unexplained: r.unexplainedDifference,
        control_items: r.reconcilingItems.filter((i) => i.bridge === 'subledger_to_control'),
        aged_items: aged.map((i) => ({ type: i.type, amount: i.amount, documentIds: i.documentIds })),
      }).toEqual({
        subledger: c.open, control: c.open, aged: c.open - c.credit,
        difference: 0, unexplained: 0, control_items: [],
        aged_items: c.credit === 0 ? [] : [{
          type: 'unallocated_credit_note', amount: c.credit,
          documentIds: [c.role === 'ar' ? ids.arCnu : ids.apCnu],
        }],
      });
    });
  }
});

/**
 * A NULL-status payment is IN FORCE — the convention documentPopulation uses
 * for invoices and R-083 adopts for payments (settlementPopulation). Master's
 * unapplied cash read `status <> 'cancelled'`, which drops NULL, while its
 * orphan scan still counted the payment as claiming its journal: the cash fell
 * into the residual. Both payments here are confirmed/processed through the
 * real services and then have their status overwritten with NULL; so is one
 * payment of a processed batch, which the batch's own posting must still count.
 *
 * At a date BEFORE the payment only the residual is asserted: master's
 * settlement rewind drops a NULL-status payment (R-083's open item), so the
 * subledger and the control account genuinely disagree there until R-083
 * lands, and the reconciliation must still close its arithmetic.
 */
describeIfDb('R-084 a NULL-status payment is in force', () => {
  beforeAll(async () => {
    const { sql } = await import('@/lib/neon');
    await seedCompany(nb);
    const rc = await receipt(nb, '-CP-N', 400, [[await arDoc(nb, '-AR-N'), 400]]);
    const sp = await payment(nb, '-SP-N', 400, [[await apDoc(nb, '-AP-N'), 400]]);
    await sql`UPDATE customer_payments SET status = NULL WHERE id = ${rc}::UUID AND company_id = ${nb.company}::UUID`;
    await sql`UPDATE supplier_payments SET status = NULL WHERE id = ${sp}::UUID AND company_id = ${nb.company}::UUID`;
    await batch(nb, [[[await apDoc(nb, '-AP-NB'), 400]]]);
    await sql`UPDATE supplier_payments SET status = NULL WHERE batch_id IS NOT NULL AND company_id = ${nb.company}::UUID`;
  }, 120000);

  afterAll(async () => { await cleanup(nb); }, 120000);

  const reconcile = (books: R084Books, role: 'ar' | 'ap', asAt: string) =>
    inTx(books, () => reconcileSubledger(books.company, role, asAt));

  for (const role of ['ar', 'ap'] as const) {
    for (const asAt of [MID, TODAY]) {
      it(`${role.toUpperCase()} at ${asAt === TODAY ? 'today' : 'a date after the payment'}: applied, and nothing is named`, async () => {
        const r = await reconcile(nb, role, asAt);
        // AR: one invoice; AP: the direct bill and the batch bill, 400 paid on each.
        const open = (role === 'ar' ? 1 : 2) * (GROSS - 400);
        expect({
          subledger: r.subledgerTotal, control: r.controlAccountBalance,
          difference: r.difference, unexplained: r.unexplainedDifference, items: r.reconcilingItems,
        }).toEqual({ subledger: open, control: open, difference: 0, unexplained: 0, items: [] });
      });
    }
    it(`${role.toUpperCase()} before the payment: whatever the rewind says, the residual is 0`, async () => {
      const r = await reconcile(nb, role, PAST);
      expect(r.controlAccountBalance).toBe((role === 'ar' ? 1 : 2) * GROSS);
      expect(r.unexplainedDifference).toBe(0);
    });
  }
});

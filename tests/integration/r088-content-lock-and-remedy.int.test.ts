// R-088 round 2 — three pins the first round's suite did not carry (blind review LOW-1..3).
//
//  1. The content lock's wait is BOUNDED. It is taken inside
//     `lockCapturedDocumentForUpdate`'s 5s `lock_timeout` window; taken after it,
//     a request queued behind another holder of the same content waits for as
//     long as that holder lives and then posts. Held here from an independent
//     session for longer than the bound: the request must give up with a retry
//     refusal, before the holder lets go, having written nothing.
//  2. The claim's OWN not-extracted refusal. Every route asks the read guard
//     first, so only a route that forgot it reaches this line — the test calls
//     the claim directly, as such a route would.
//  3. The copy refusal names an undo that EXISTS for the state the original's
//     output is in: a draft journal cannot be reversed.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { claimCapturedDocumentForPosting } from '@/modules/accounting/services/capture/captureRowLock';
import {
  createPayment, documentAction, freshHash, invoiceAction, invoiceOf, journalAction, journalIdOf,
  message, outputsOf, paymentAction, pipeline, postExpense, purgeR088, receiptToJournal, seedDoc,
  seedEvent, seedR088, slip, type R088Fixture,
} from './helpers/r088Fixture';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let fx: R088Fixture;

async function postedAt(documentId: string): Promise<unknown> {
  return (await pool.query('SELECT posted_at FROM captured_documents WHERE id=$1', [documentId])).rows[0]?.posted_at;
}

async function journalStatus(documentId: string): Promise<string> {
  return String((await pool.query(
    "SELECT status FROM gl_journal_entries WHERE company_id=$1 AND source_document_id=$2 AND source='auto_expense_receipt'",
    [fx.company, documentId])).rows[0]?.status);
}

beforeAll(async () => { fx = await seedR088(pool); });

afterAll(async () => {
  try { await purgeR088(pool, [fx.company], [fx.admin]); } finally { await pool.end(); }
}, 60_000);

describe('R-088 the content-lock wait is bounded', () => {
  it('gives up with a retry refusal while another session holds the content, writing nothing', async () => {
    const hash = freshHash();
    const doc = await seedDoc(fx, hash, slip(2210, 'R088-LOCK'));
    const HOLD_MS = 8000;

    const holder = await pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1::TEXT, 0))',
      [`captured_content:${fx.company}:${hash}`]);
    const released = new Promise<void>((resolve) => {
      setTimeout(() => {
        void holder.query('ROLLBACK').then(() => { holder.release(); resolve(); });
      }, HOLD_MS);
    });

    const started = Date.now();
    const result = await receiptToJournal(fx, doc);
    const elapsed = Date.now() - started;
    await released;

    expect(result.state.statusCode).toBe(400);
    expect(message(result)).toMatch(/retry/i);
    // Answered at the 5s bound, not when the holder let go.
    expect(elapsed).toBeGreaterThanOrEqual(4500);
    expect(elapsed).toBeLessThan(HOLD_MS - 1000);
    expect(await outputsOf(fx, doc)).toEqual({ journals: 0, invoices: 0, claims: 0 });
    expect(await postedAt(doc)).toBeNull();
  }, 30_000);
});

describe('R-077 the claim refuses an unread document on its own', () => {
  it('refuses the empty default without the route read guard, and stamps nothing', async () => {
    const doc = await seedDoc(fx, freshHash(), null);
    expect(await claimCapturedDocumentForPosting(fx.company, doc)).toMatchObject({ reason: 'not_extracted' });
    expect(await postedAt(doc)).toBeNull();
  });

  it('claims a read document — the fence fails in neither direction', async () => {
    const doc = await seedDoc(fx, freshHash(), slip(2320, 'R088-CLAIM'));
    expect(await claimCapturedDocumentForPosting(fx.company, doc)).toBeNull();
    expect(await postedAt(doc)).not.toBeNull();
  });
});

describe('R-088 the copy refusal names an undo that exists', () => {
  it('a DRAFT original: says confirm or reject, and that undo lets the copy post', async () => {
    const hash = freshHash();
    const original = await seedDoc(fx, hash, slip(2430, 'R088-DRAFT'));
    const copy = await seedDoc(fx, hash, slip(2430, 'R088-DRAFT'));
    expect((await receiptToJournal(fx, original)).state.statusCode).toBe(200);
    expect(await journalStatus(original)).toBe('draft');

    const refused = await receiptToJournal(fx, copy);
    expect(refused.state.statusCode).toBe(400);
    expect(message(refused)).toMatch(/confirm or reject the original/);
    expect(message(refused)).not.toMatch(/reverse/i);

    expect((await documentAction(fx, original, 'confirm')).state.statusCode).toBe(200);
    expect((await receiptToJournal(fx, copy)).state.statusCode).toBe(200);
  });

  it('a POSTED original journal: says reverse', async () => {
    const hash = freshHash();
    const original = await seedDoc(fx, hash, slip(2540, 'R088-POSTED'));
    const copy = await seedDoc(fx, hash, slip(2540, 'R088-POSTED'));
    expect((await receiptToJournal(fx, original)).state.statusCode).toBe(200);
    expect((await journalAction(fx, await journalIdOf(fx, original), 'post')).state.statusCode).toBe(200);
    expect(message(await receiptToJournal(fx, copy))).toMatch(/reverse the original's journal/);
  });

  it('a supplier-invoice original: says cancel the invoice', async () => {
    const hash = freshHash();
    const original = await seedDoc(fx, hash, slip(2650, 'R088-INV'));
    const copy = await seedDoc(fx, hash, slip(2650, 'R088-INV'));
    expect((await pipeline(fx, original)).state.statusCode).toBe(200);
    expect(message(await receiptToJournal(fx, copy))).toMatch(/cancel the original's supplier invoice/);
  });

  it('a PAID invoice original: says void the payment then cancel, and that undo lets the copy post', async () => {
    // The state R-088 exists for — the duplicate arrives after the first bill
    // was paid — and the one the refusal used to answer with "credit the
    // invoice": a credit note writes no `supplier_invoices.status`, so nothing
    // released the document and the copy stayed refused for good (round-2
    // MEDIUM-1). Driven through the real payment routes, not a hand UPDATE.
    const hash = freshHash();
    const original = await seedDoc(fx, hash, slip(2870, 'R088-PAID'));
    const copy = await seedDoc(fx, hash, slip(2870, 'R088-PAID'));
    expect((await pipeline(fx, original)).state.statusCode).toBe(200);
    const invoice = await invoiceOf(fx, original);

    const created = await createPayment(fx, {
      supplierId: fx.supplier, paymentDate: '2026-04-11', totalAmount: 2870,
      paymentMethod: 'eft', allocations: [{ invoiceId: invoice.id, amount: 2870 }],
    });
    expect(created.state.statusCode).toBe(201);
    const paymentId = String((created.state.body as { data: { id: string } }).data.id);
    expect((await paymentAction(fx, paymentId, 'approve')).state.statusCode).toBe(200);
    expect((await paymentAction(fx, paymentId, 'process')).state.statusCode).toBe(200);
    expect((await invoiceOf(fx, original)).status).toBe('paid');

    const refused = await receiptToJournal(fx, copy);
    expect(refused.state.statusCode).toBe(400);
    expect(message(refused)).toMatch(/void the payment on the original's supplier invoice, then cancel/);
    expect(message(refused)).not.toMatch(/credit/);

    // The remedy, followed exactly: the cancel alone is refused while the
    // payment stands, and the pair releases the document.
    expect((await paymentAction(fx, paymentId, 'void')).state.statusCode).toBe(200);
    expect((await invoiceAction(fx, invoice.id, 'cancel')).state.statusCode).toBe(200);
    expect((await receiptToJournal(fx, copy)).state.statusCode).toBe(200);
  }, 30_000);

  it('an expense-claim original: says reject or cancel the claim', async () => {
    const hash = freshHash();
    const original = await seedDoc(fx, hash, slip(2760, 'R088-CLM'));
    const copy = await seedDoc(fx, hash, slip(2760, 'R088-CLM'));
    const posted = await postExpense(fx, await seedEvent(fx, original), { employeeId: fx.employee });
    expect(posted.state.statusCode).toBe(200);
    expect(message(await receiptToJournal(fx, copy))).toMatch(/reject or cancel the original's expense claim/);
  });
});

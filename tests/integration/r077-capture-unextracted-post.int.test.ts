// R-077. A capture event posted before its document was ever extracted.
//
// `captured_documents.extracted_data` is `JSONB DEFAULT '{}'` (migration 233)
// and no ingest INSERT but the legacy one sets it, so until `routeEvent` has
// written a reading the column holds `{}` — which is truthy, so every route's
// `!extracted_data` refusal never fired. Measured by the R-058 round-4
// reviewer: post-expense on a 'received' event answered 200 and booked an
// expense claim with no document behind it.
//
// The refusal is now one rule (`refusalForPosting`'s 'not_extracted') that
// every posting route reads under its lock and that the claim re-checks, so
// it is asserted here route by route, by ledger outcome, and in the other
// direction too: a document that WAS read still posts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import {
  capturePost, freshHash, message, outputsOf, pipeline, postExpense, purgeR088,
  receiptToJournal, seedDoc, seedEvent, seedR088, slip, VENDOR, type R088Fixture,
} from './helpers/r088Fixture';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let fx: R088Fixture;

const NONE = { journals: 0, invoices: 0, claims: 0 };

beforeAll(async () => { fx = await seedR088(pool); });

afterAll(async () => {
  try { await purgeR088(pool, [fx.company], [fx.admin]); } finally { await pool.end(); }
}, 60_000);

describe('R-077 post-expense refuses a document nobody has read', () => {
  it('refuses the employee claim on a received event carrying the empty default', async () => {
    const doc = await seedDoc(fx, freshHash(), null);
    const refused = await postExpense(fx, await seedEvent(fx, doc, 'received'), { employeeId: fx.employee });
    expect(refused.state.statusCode).toBe(400);
    expect(message(refused)).toMatch(/extract/i);
    expect(await outputsOf(fx, doc)).toEqual(NONE);
  });

  it('refuses the petty-cash journal on an extracting event carrying the empty default', async () => {
    const doc = await seedDoc(fx, freshHash(), null);
    const refused = await postExpense(fx, await seedEvent(fx, doc, 'extracting'));
    expect(refused.state.statusCode).toBe(400);
    expect(message(refused)).toMatch(/extract/i);
    expect(await outputsOf(fx, doc)).toEqual(NONE);
  });

  it('refuses a reading that found no total — the claim would be for R0.00', async () => {
    const doc = await seedDoc(fx, freshHash(), { vendorName: VENDOR, date: '2026-04-10', totalAmount: null });
    const refused = await postExpense(fx, await seedEvent(fx, doc), { employeeId: fx.employee });
    expect(refused.state.statusCode).toBe(400);
    expect(await outputsOf(fx, doc)).toEqual(NONE);
  });

  it('still posts a document that was read — the guard fails in neither direction', async () => {
    const claimDoc = await seedDoc(fx, freshHash(), slip(1150, 'R077-OK-1'));
    const journalDoc = await seedDoc(fx, freshHash(), slip(1260, 'R077-OK-2'));
    const claim = await postExpense(fx, await seedEvent(fx, claimDoc), { employeeId: fx.employee });
    const journal = await postExpense(fx, await seedEvent(fx, journalDoc));
    expect([claim.state.statusCode, journal.state.statusCode]).toEqual([200, 200]);
    expect((await outputsOf(fx, claimDoc)).claims).toBe(1);
    expect((await outputsOf(fx, journalDoc)).journals).toBe(1);
  });
});

describe('R-077 the other posting routes refuse the empty default by the same rule', () => {
  it('receipt-to-journal, capture post and ai-invoice-pipeline write nothing', async () => {
    const forJournal = await seedDoc(fx, freshHash(), null);
    const forInvoice = await seedDoc(fx, freshHash(), null);
    const forPipeline = await seedDoc(fx, freshHash(), null);
    const results = [
      await receiptToJournal(fx, forJournal),
      await capturePost(fx, await seedEvent(fx, forInvoice, 'received')),
      await pipeline(fx, forPipeline),
    ];
    for (const r of results) {
      expect(r.state.statusCode).toBe(400);
      expect(message(r)).toMatch(/extract/i);
    }
    for (const doc of [forJournal, forInvoice, forPipeline]) expect(await outputsOf(fx, doc)).toEqual(NONE);
  });
});

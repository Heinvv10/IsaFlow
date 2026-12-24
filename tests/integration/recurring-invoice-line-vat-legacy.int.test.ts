/**
 * LEGACY recurring invoice templates (amounts_are NULL) under migration 1068:
 * - a legacy template is legacy whatever its line JSON holds: one from before 1068 with a stray vatType key, renamed
 *   only, keeps its figures and its stored line text, and a case-only edit rewrites it in place;
 * - an edit by the previous build (lines or header figures changed, the version not bumped) has its version advanced
 *   by the trigger, so a page loaded before it is refused; a writer that bumps it itself is bumped once, never twice;
 *   the run's own updates and a pause leave the version as it is.
 * The fixture is helpers/recurringLineVatFixture. Disposable databases only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import recurringInvoices from '../../pages/api/accounting/recurring-invoices';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import type { LineRevenueFixture } from './helpers/lineRevenueFixture';
import { callRoute } from './r035-approval.helpers';
import { URL, body, lineText, plantHistoricalLegacy, plantLegacy, setupRecurringVat, teardownRecurringVat, tmpl } from './helpers/recurringLineVatFixture';

const describeIfDisposable = isDisposableDb() ? describe : describe.skip;
let f: LineRevenueFixture, pool: Pool, tokens: Record<string, string> = {}, user = '';
const put = (b: Record<string, unknown>) => callRoute(recurringInvoices, tokens[user]!, f.fx.companyId, 'PUT', b, URL);
const version = async (id: string) => Number(((await pool.query('SELECT version FROM recurring_invoices WHERE id = $1', [id])).rows[0] as { version: number }).version);

describeIfDisposable('legacy recurring invoice templates (amounts_are NULL)', () => {
  beforeAll(async () => { ({ f, pool, tokens, user } = await setupRecurringVat()); }, 60_000);
  afterAll(async () => { await teardownRecurringVat(); });

  it('a legacy R100 14% template whose line JSON holds a stray vatType, renamed only: stays R114, its line text identical', async () => {
    const id = await plantHistoricalLegacy([{ description: 'Fee', quantity: 1, unitPrice: 100, vatType: 'exempt' }], { subtotal: 100, rate: 14, tax: 14, total: 114 });
    const before = await lineText(id);
    const r = await put({ id, version: 1, templateName: 'Renamed', lineItems: [{ description: 'Fee', quantity: 1, unitPrice: 100, lineNo: 1 }] });
    expect(r.state.statusCode, JSON.stringify(r.state.body)).toBe(200);
    expect(await tmpl(id)).toMatchObject({ subtotal: 100, tax: 14, total: 114, rate: 14, amounts_are: null });
    expect(await lineText(id)).toBe(before);
    // A case-only description edit rewrites that stored JSON in place (kept, still R114, the stray key kept).
    const kept = await put({ id, version: await version(id), lineItems: [{ description: 'FEE', quantity: 1, unitPrice: 100, lineNo: 1 }] });
    expect(kept.state.statusCode, JSON.stringify(kept.state.body)).toBe(200);
    expect(await tmpl(id)).toMatchObject({ total: 114, amounts_are: null, line_items: [{ description: 'FEE', quantity: 1, unitPrice: 100, vatType: 'exempt' }] });
  });

  it('the previous build\'s edit advances the version: a page loaded before it is refused and its change stays', async () => {
    const id = await plantLegacy([{ description: 'Fee', quantity: 1, unitPrice: 100 }], { subtotal: 100, rate: 15, tax: 15, total: 115 });
    expect(await version(id)).toBe(1); // the current tab loads it here
    // What the previous API writes: R200, the header recalculated, no version bump.
    await pool.query(`UPDATE recurring_invoices SET line_items = '[{"description": "Fee", "quantity": 1, "unitPrice": 200}]'::JSONB,
      subtotal = 200, tax_amount = 30, total_amount = 230 WHERE id = $1`, [id]);
    expect(await version(id)).toBe(2);
    const stale = await put({ id, version: 1, lineItems: [{ description: 'Fee', quantity: 2, unitPrice: 100, vatType: 'standard' }], amountsAre: 'exclusive' });
    expect(stale.state.statusCode).toBe(409);
    expect(body(stale).error?.details?.code).toBe('RECURRING_INVOICE_EDIT_CONFLICT');
    expect(await tmpl(id)).toMatchObject({ subtotal: 200, total: 230, amounts_are: null });
    // A header figure alone changed by the previous build advances it too.
    await pool.query('UPDATE recurring_invoices SET tax_rate = 14, tax_amount = 28, total_amount = 228 WHERE id = $1', [id]);
    expect(await version(id)).toBe(3);
  });

  it('an older build writing typed lines onto a legacy row whose lines had none is refused (reload)', async () => {
    const id = await plantLegacy([{ description: 'Fee', quantity: 1, unitPrice: 100 }], { subtotal: 100, rate: 15, tax: 15, total: 115 });
    const before = await lineText(id);
    await expect(pool.query(`UPDATE recurring_invoices SET line_items = '[{"description": "Fee", "quantity": 1, "unitPrice": 100, "vatType": "standard"}]'::JSONB
      WHERE id = $1`, [id])).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('out-of-date page or client; reload and try again') });
    expect([await lineText(id), await version(id)]).toEqual([before, 1]);
  });

  it.each([['subtotal', 'subtotal = 101'], ['tax_amount', 'tax_amount = 16'], ['total_amount', 'total_amount = 116'], ['tax_rate', 'tax_rate = 14']])(
    'a legacy row whose %s alone changes without a bump is advanced exactly once', async (_col, set) => {
      const id = await plantLegacy([{ description: 'Fee', quantity: 1, unitPrice: 100 }], { subtotal: 100, rate: 15, tax: 15, total: 115 });
      await pool.query(`UPDATE recurring_invoices SET ${set} WHERE id = $1`, [id]);
      expect(await version(id)).toBe(2);
    });

  it('a writer that bumps the version itself is bumped once; the run, a pause and a name-only edit of the previous build are not bumped', async () => {
    const id = await plantLegacy([{ description: 'Fee', quantity: 1, unitPrice: 100 }], { subtotal: 100, rate: 15, tax: 15, total: 115 });
    // The current code's edits (a priced edit, a name-only edit) each bump exactly once.
    const priced = await put({ id, version: 1, amountsAre: 'exclusive', lineItems: [{ description: 'Fee', quantity: 1, unitPrice: 120, vatType: 'standard' }] });
    expect(priced.state.statusCode, JSON.stringify(priced.state.body)).toBe(200);
    expect(await version(id)).toBe(2);
    const legacy = await plantLegacy([{ description: 'Fee', quantity: 1, unitPrice: 100 }], { subtotal: 100, rate: 15, tax: 15, total: 115 });
    await pool.query(`UPDATE recurring_invoices SET line_items = '[{"description": "Fee", "quantity": 3, "unitPrice": 100}]'::JSONB,
      subtotal = 300, version = version + 1 WHERE id = $1`, [legacy]);
    expect(await version(legacy)).toBe(2);
    expect((await put({ id: legacy, version: 2, templateName: 'Renamed' })).state.statusCode).toBe(200);
    expect(await version(legacy)).toBe(3);
    await pool.query('UPDATE recurring_invoices SET next_run_date = next_run_date + 1, run_count = run_count + 1, last_run_date = CURRENT_DATE WHERE id = $1', [legacy]);
    await pool.query("UPDATE recurring_invoices SET status = 'paused' WHERE id = $1", [legacy]);
    await pool.query("UPDATE recurring_invoices SET template_name = 'Old build rename', line_items = line_items, subtotal = subtotal WHERE id = $1", [legacy]);
    expect(await version(legacy)).toBe(3);
  });
});

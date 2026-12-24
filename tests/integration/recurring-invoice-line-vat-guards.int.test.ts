/**
 * Per-line VAT on recurring invoice templates (migration 1068) against real PostgreSQL: what an EDIT must be based on
 * (the fixture is helpers/recurringLineVatFixture):
 * - a no-VAT template of a company registered since: a changed line naming no VAT type is refused (400), nothing written;
 * - a typed template saved with lines that carry no type and no amounts mode (an out-of-date page) is a 409, nothing
 *   written; the same write made straight in SQL without bumping the version (an older build) is refused by the trigger,
 *   while the run's own updates, a version-bumping edit to untyped lines and an untyped template's rewrite go through;
 * - a null unit price is refused on create and edit (400), never stored as 0;
 * - optimistic concurrency: an edit based on an older version is a 409 and writes nothing; one based on the current
 *   version saves; a run between loading and saving does not move the version;
 * - a saved zero-rated line resent with the type exempt is stored exempt.
 *
 * Disposable databases only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { sql } from '@/lib/neon';
import { runRecurringInvoice } from '@/modules/accounting/services/ar/recurringInvoiceRun';
import { rearrangeTemplateLines } from '@/modules/accounting/services/ar/recurringInvoiceLineVat';
import recurringInvoices from '../../pages/api/accounting/recurring-invoices';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import { inTx } from './helpers/l1FifoFixture';
import type { LineRevenueFixture } from './helpers/lineRevenueFixture';
import { callRoute } from './r035-approval.helpers';
import { URL, body, create, due, lineText, plantLegacy, setupRecurringVat, teardownRecurringVat, tmpl } from './helpers/recurringLineVatFixture';

vi.mock('@/modules/accounting/services/ar/invoicePdfSnapshotService', () => ({
  snapshotInvoicePdf: vi.fn(async () => ({ documentId: null, wasExisting: false })),
}));

const describeIfDisposable = isDisposableDb() ? describe : describe.skip;
let f: LineRevenueFixture, pool: Pool, tokens: Record<string, string> = {}, user = '';

const version = async (id: string) => Number(((await sql`SELECT version FROM recurring_invoices WHERE id = ${id}::UUID`) as { version: number }[])[0]!.version);
// The current edit page's PUT: based on the template's version unless the body names one (`version: undefined`: a page
// or client from before the version).
const put = async (companyId: string, b: Record<string, unknown>) =>
  callRoute(recurringInvoices, tokens[user]!, companyId, 'PUT', 'version' in b ? b : { ...b, version: await version(String(b.id)) }, URL);
const std = (unitPrice: number, extra: Record<string, unknown> = {}) => ({ description: 'Retainer', quantity: 1, unitPrice, vatType: 'standard', ...extra });

describeIfDisposable('per-line VAT on recurring invoices: what an edit must be based on', () => {
  beforeAll(async () => {
    ({ f, pool, tokens, user } = await setupRecurringVat());
  }, 60_000);
  afterAll(async () => { await teardownRecurringVat(); });

  it('a no-VAT template of a company registered since: a changed line naming no type is refused, nothing written', async () => {
    const id = await create(f.other.companyId, f.other.customerId, { lineItems: [{ description: 'Fee', quantity: 1, unitPrice: 100 }] });
    const before = await lineText(id);
    await pool.query('UPDATE companies SET vat_system_type = NULL, vat_period = NULL WHERE id = $1', [f.other.companyId]);
    try {
      const r = await put(f.other.companyId, { id, amountsAre: 'exclusive', lineItems: [{ description: 'Fee', quantity: 2, unitPrice: 100 }] });
      expect(r.state.statusCode).toBe(400);
      expect(body(r).error?.details?.code).toBe('INVOICE_LINE_VAT_REFUSED');
      expect(await lineText(id)).toBe(before);
    } finally {
      await pool.query("UPDATE companies SET vat_system_type = 'none', vat_period = 'none' WHERE id = $1", [f.other.companyId]);
    }
  });

  it('a no-VAT template of a company registered since: a header taxRate (0 from a stale page) with untyped lines is refused too', async () => {
    const id = await create(f.other.companyId, f.other.customerId, { lineItems: [{ description: 'Fee', quantity: 1, unitPrice: 100 }] });
    const before = await lineText(id);
    await pool.query('UPDATE companies SET vat_system_type = NULL, vat_period = NULL WHERE id = $1', [f.other.companyId]);
    try {
      const r = await put(f.other.companyId, { id, taxRate: 0, lineItems: [{ description: 'Fee', quantity: 2, unitPrice: 100 }] });
      expect(r.state.statusCode).toBe(400);
      expect(body(r).error?.details?.code).toBe('INVOICE_LINE_VAT_REFUSED');
      expect(await lineText(id)).toBe(before);
    } finally {
      await pool.query("UPDATE companies SET vat_system_type = 'none', vat_period = 'none' WHERE id = $1", [f.other.companyId]);
    }
  });

  describe('a reorder-only / case-only PUT through the route: one version bump, the order and text written', () => {
    const descriptions = async (id: string) => ((await tmpl(id)).line_items as Record<string, unknown>[]).map((l) => l.description);
    const reorder = async (companyId: string, id: string, lineItems: Record<string, unknown>[]) => {
      const v = await version(id);
      const r = await put(companyId, { id, version: v, amountsAre: 'exclusive', lineItems });
      expect(r.state.statusCode, JSON.stringify(r.state.body)).toBe(200);
      expect(await version(id)).toBe(v + 1);
      expect((r.state.body as { data?: { version?: number } }).data?.version).toBe(v + 1);
    };
    it('(a) an all-typed template', async () => {
      const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100), { ...std(50), description: 'Second' }] });
      await reorder(f.fx.companyId, id, [{ ...std(50), description: 'SECOND' }, std(100)]);
      expect(await descriptions(id)).toEqual(['SECOND', 'Retainer']);
    });
    it('(b) a partly typed row (one typed line, one untyped)', async () => {
      const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100), { ...std(50), description: 'Second' }] });
      await pool.query(`UPDATE recurring_invoices SET line_items = jsonb_set(line_items, '{1}', (line_items -> 1) - 'vatType' - 'taxAmount' - 'amount' - 'taxRate'),
        version = version + 1 WHERE id = $1`, [id]);
      await reorder(f.fx.companyId, id, [{ ...std(50), description: 'second' }, std(100)]);
      expect(await descriptions(id)).toEqual(['second', 'Retainer']);
    });
    it('(c) a no-VAT row', async () => {
      const id = await create(f.other.companyId, f.other.customerId, { lineItems: [{ description: 'Fee', quantity: 1, unitPrice: 100 }, { description: 'Other', quantity: 1, unitPrice: 50 }] });
      await reorder(f.other.companyId, id, [{ description: 'OTHER', quantity: 1, unitPrice: 50 }, { description: 'Fee', quantity: 1, unitPrice: 100 }]);
      expect(await descriptions(id)).toEqual(['OTHER', 'Fee']);
    });
    it('the rewrite helper on a partly typed row bumps the version (the edit\'s one bump) and so passes the trigger', async () => {
      const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100), { ...std(50), description: 'Second' }] });
      await pool.query(`UPDATE recurring_invoices SET line_items = jsonb_set(line_items, '{1}', (line_items -> 1) - 'vatType' - 'taxAmount' - 'amount' - 'taxRate'),
        version = version + 1 WHERE id = $1`, [id]);
      const v = await version(id);
      await inTx(f.fx, () => rearrangeTemplateLines(f.fx.companyId, id, [{ o: 0, i: 1, d: 'Second' }, { o: 1, i: 0, d: 'Retainer' }], null));
      expect(await descriptions(id)).toEqual(['Second', 'Retainer']);
      expect(await version(id)).toBe(v + 1);
    });
    it('a write that lists the lines but leaves them as they are is not judged, even on a partly typed row', async () => {
      const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100), { ...std(50), description: 'Second' }] });
      await pool.query(`UPDATE recurring_invoices SET line_items = jsonb_set(line_items, '{1}', (line_items -> 1) - 'vatType' - 'taxAmount' - 'amount' - 'taxRate'),
        version = version + 1 WHERE id = $1`, [id]);
      await pool.query("UPDATE recurring_invoices SET line_items = line_items, template_name = 'Kept lines' WHERE id = $1", [id]);
      expect(((await pool.query('SELECT template_name FROM recurring_invoices WHERE id = $1', [id])).rows[0] as { template_name: string }).template_name).toBe('Kept lines');
    });
    it('a write from before 1068 that keeps the typed lines and adds an untyped one (no version bump) is refused', async () => {
      const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100)] });
      const before = await lineText(id);
      await expect(pool.query(`UPDATE recurring_invoices SET line_items = line_items || '[{"description": "Added", "quantity": 1, "unitPrice": 10}]'::JSONB,
        subtotal = subtotal + 10, total_amount = total_amount + 10 WHERE id = $1`, [id])).rejects.toMatchObject({ code: '23514' });
      expect(await lineText(id)).toBe(before);
    });
  });

  it('a create the page priced with no VAT (noVat) for a company registered since is refused; while not registered it creates', async () => {
    const post = (companyId: string, customerId: string) => callRoute(recurringInvoices, tokens[user]!, companyId, 'POST', {
      templateName: 'No VAT page', clientId: customerId, frequency: 'monthly', nextRunDate: '2026-12-01', amountsAre: 'exclusive', noVat: true,
      lineItems: [{ description: 'Fee', quantity: 1, unitPrice: 100 }],
    }, URL);
    const refused = await post(f.fx.companyId, f.fx.customerId);
    expect(refused.state.statusCode).toBe(400);
    expect(body(refused).error?.details?.code).toBe('INVOICE_LINE_VAT_REFUSED');
    const ok = await post(f.other.companyId, f.other.customerId);
    expect(ok.state.statusCode, JSON.stringify(ok.state.body)).toBe(200);
    expect(await tmpl(String(body(ok).data!.id))).toMatchObject({ tax: 0, amounts_are: 'exclusive' });
  });

  it('a changed edit with noVat (page read the company as not registered) of a company registered now is refused', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100)] });
    const before = await lineText(id);
    const r = await put(f.fx.companyId, { id, amountsAre: 'exclusive', noVat: true, lineItems: [{ description: 'Retainer', quantity: 2, unitPrice: 100 }] });
    expect(r.state.statusCode).toBe(400);
    expect(body(r).error?.details?.code).toBe('INVOICE_LINE_VAT_REFUSED');
    expect(await lineText(id)).toBe(before);
  });

  it('GET ?id= reads one template of this company only (another company\'s id or a non-uuid: none)', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100)] });
    const get = (companyId: string, q: string) => callRoute(recurringInvoices, tokens[user]!, companyId, 'GET', undefined, URL, { id: q });
    const items = (r: Awaited<ReturnType<typeof get>>) => (r.state.body as { data?: { items?: { id: string; version: number }[] } }).data?.items ?? [];
    expect(items(await get(f.fx.companyId, id)).map((i) => i.id)).toEqual([id]);
    expect(items(await get(f.fx.companyId, id))[0]!.version).toBe(await version(id));
    expect(items(await get(f.other.companyId, id))).toEqual([]);
    expect(items(await get(f.fx.companyId, 'not-a-uuid'))).toEqual([]);
    // A repeated id is a 400, never the whole list.
    const twice = await callRoute(recurringInvoices, tokens[user]!, f.fx.companyId, 'GET', undefined, URL, { id: [id, id] } as never);
    expect(twice.state.statusCode).toBe(400);
    expect(items(twice)).toEqual([]);
  });

  it('a PUT answers with the template as stored (the edit page\'s next baseline) and its new version', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100)] });
    const r = await put(f.fx.companyId, { id, version: await version(id), amountsAre: 'exclusive', lineItems: [std(200, { quantity: '1.50' })] });
    expect(r.state.statusCode).toBe(200);
    const d = (r.state.body as { data?: { version?: number; template?: { id: string; version: number; lineItems: Record<string, unknown>[] } } }).data!;
    expect(d.version).toBe(await version(id));
    expect(d.template).toMatchObject({ id, version: d.version });
    expect(d.template!.lineItems).toEqual((await tmpl(id)).line_items);
    // As stored (the text sent is a number, with the line's own amount), not as sent.
    expect(d.template!.lineItems[0]).toMatchObject({ quantity: 1.5, amount: 300, vatType: 'standard' });
  });

  it('a typed template saved by an out-of-date page (no types, no mode) is a 409; the same write in SQL is refused by the trigger', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { amountsAre: 'inclusive', lineItems: [std(115)] });
    const before = await lineText(id);
    const r = await put(f.fx.companyId, { id, version: undefined, templateName: 'Renamed', lineItems: [{ description: 'Retainer', quantity: 1, unitPrice: 115 }] });
    expect(r.state.statusCode).toBe(409);
    expect(body(r).error?.details?.code).toBe('RECURRING_INVOICE_PAGE_OUTDATED');
    expect(await lineText(id)).toBe(before);
    // What the previous build's edit writes: untyped lines, the header from one rate, no version bump.
    await expect(pool.query(`UPDATE recurring_invoices SET line_items = '[{"description": "Retainer", "quantity": 1, "unitPrice": 115}]'::JSONB,
      subtotal = 115, tax_amount = 17.25, total_amount = 132.25 WHERE id = $1`, [id])).rejects.toMatchObject({ code: '23514',
      // The older build answers its own generic 400; the driver logs this message, so it says what happened.
      message: expect.stringContaining('this template was edited by an out-of-date page or client; reload and try again') });
    expect(await lineText(id)).toBe(before);
    // GET-copied lines (each still typed) at a changed price, with header-rate figures: also not a per-line VAT edit.
    await expect(pool.query(`UPDATE recurring_invoices SET line_items = jsonb_set(line_items, '{0,unitPrice}', '230'),
      subtotal = 230, tax_amount = 34.5, total_amount = 264.5 WHERE id = $1`, [id])).rejects.toMatchObject({ code: '23514' });
    expect(await lineText(id)).toBe(before);
    // The run's own updates, a pause, and a version-bumping rewrite go through.
    await pool.query('UPDATE recurring_invoices SET next_run_date = next_run_date + 1, run_count = run_count + 1, status = $2 WHERE id = $1', [id, 'paused']);
    await pool.query("UPDATE recurring_invoices SET line_items = jsonb_set(line_items, '{0,description}', '\"RETAINER\"'), status = 'active', version = version + 1 WHERE id = $1", [id]);
    expect((await tmpl(id)).amounts_are).toBe('inclusive');
  });

  it('the trigger judges only templates written since 1068: a version-bumping edit passes, a no-VAT rewrite without one does not, a legacy row is not judged', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100)] });
    await pool.query(`UPDATE recurring_invoices SET line_items = '[{"description": "Retainer", "quantity": 1, "unitPrice": 100}]'::JSONB,
      tax_amount = 0, total_amount = 100, tax_rate = 0, version = version + 1 WHERE id = $1`, [id]);
    await expect(pool.query(`UPDATE recurring_invoices SET line_items = '[{"description": "Other", "quantity": 1, "unitPrice": 100}]'::JSONB WHERE id = $1`, [id]))
      .rejects.toMatchObject({ code: '23514' });
    // An older build editing a LEGACY template (amounts_are NULL), as it always did.
    await pool.query("UPDATE recurring_invoices SET amounts_are = NULL, version = version + 1 WHERE id = $1", [id]);
    await pool.query(`UPDATE recurring_invoices SET line_items = '[{"description": "Other", "quantity": 1, "unitPrice": 100}]'::JSONB, subtotal = 100 WHERE id = $1`, [id]);
    expect(((await tmpl(id)).line_items as Record<string, unknown>[])[0]).toEqual({ description: 'Other', quantity: 1, unitPrice: 100 });
  });

  it.each([['legacy', 'fx'], ['no-VAT', 'other']] as const)('lines sent without a version are refused (reload) for a %s template; a header-only edit without one saves', async (_k, co) => {
    const { companyId, customerId } = f[co];
    // A real legacy row (amounts_are NULL, as the code before 1068 wrote it), or a no-VAT one (the company not registered).
    const id = co === 'fx' ? await plantLegacy([{ description: 'Fee', quantity: 1, unitPrice: 100 }], { subtotal: 100, rate: 15, tax: 15, total: 115 })
      : await create(companyId, customerId, { lineItems: [{ description: 'Fee', quantity: 1, unitPrice: 100 }] });
    expect([(await tmpl(id)).amounts_are, (await lineText(id)).includes('vatType')]).toEqual([co === 'fx' ? null : 'exclusive', false]);
    const before = await lineText(id);
    const r = await put(companyId, { id, version: undefined, lineItems: [{ description: 'Fee', quantity: 2, unitPrice: 100 }] });
    expect(r.state.statusCode).toBe(409);
    expect(body(r).error?.details?.code).toBe('RECURRING_INVOICE_PAGE_OUTDATED');
    expect(await lineText(id)).toBe(before);
    expect((await put(companyId, { id, version: undefined, endDate: '2027-12-31' })).state.statusCode).toBe(200);
  });

  it.each([['0x10'], ['1e21'], [1e21], ['12abc'], [''], [' ']])('a quantity or price of %j is a line-numbered 400 on create and on edit', async (v) => {
    const post = (line: Record<string, unknown>) => callRoute(recurringInvoices, tokens[user]!, f.fx.companyId, 'POST', {
      templateName: 'Bad number', clientId: f.fx.customerId, frequency: 'monthly', nextRunDate: '2026-12-01', lineItems: [std(100), line],
    }, URL);
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100)] });
    const before = await lineText(id);
    for (const [field, line] of [['quantity', { ...std(100), quantity: v }], ['unit price', std(100, { unitPrice: v })]] as const) {
      for (const r of [await post(line), await put(f.fx.companyId, { id, amountsAre: 'exclusive', lineItems: [std(100), line] })]) {
        expect(r.state.statusCode).toBe(400);
        expect(JSON.stringify(r.state.body)).toMatch(new RegExp(`Line 2: ${field} (${v === 1e21 ? 'must be below' : 'is required|is not a valid number'})`));
      }
    }
    expect(await lineText(id)).toBe(before);
  });

  it('the trigger refuses an older build\'s INSERT of typed lines as a legacy template, and its header-only recalculation', async () => {
    const insert = (lines: unknown[], tax: number, total: number) => pool.query(
      `INSERT INTO recurring_invoices (company_id, template_name, client_id, frequency, next_run_date, line_items, subtotal, tax_rate, tax_amount, total_amount, created_by)
       VALUES ($1, 'Old build', $2, 'monthly', '2026-12-01', $3::JSONB, 115, 15, $4, $5, $6) RETURNING id`,
      [f.fx.companyId, f.fx.customerId, JSON.stringify(lines), tax, total, f.fx.userId]);
    // The new page's inclusive R115 line posted to the previous API: stored as legacy with R17.25 VAT on top.
    await expect(insert([{ description: 'Retainer', quantity: 1, unitPrice: 115, vatType: 'standard' }], 17.25, 132.25))
      .rejects.toMatchObject({ code: '23514', message: expect.stringContaining('out-of-date page or client; reload and try again') });
    // The previous page's own lines (no types) still insert as a legacy template.
    const legacyId = String((await insert([{ description: 'Retainer', quantity: 1, unitPrice: 115 }], 17.25, 132.25)).rows[0]!.id);
    expect((await tmpl(legacyId)).amounts_are).toBeNull();
    // An inclusive R115 template: the previous API resends its lines unchanged but recalculates the header to R132.25.
    const id = await create(f.fx.companyId, f.fx.customerId, { amountsAre: 'inclusive', lineItems: [std(115)] });
    const before = await tmpl(id);
    await expect(pool.query('UPDATE recurring_invoices SET line_items = line_items, subtotal = 115, tax_amount = 17.25, total_amount = 132.25 WHERE id = $1', [id]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query('UPDATE recurring_invoices SET tax_rate = 14 WHERE id = $1', [id])).rejects.toMatchObject({ code: '23514' });
    expect(await tmpl(id)).toMatchObject({ total: before.total, tax: before.tax, rate: before.rate });
    // The new code's full re-price (it bumps the version) goes through.
    const r = await put(f.fx.companyId, { id, version: await version(id), amountsAre: 'inclusive', lineItems: [std(230)] });
    expect(r.state.statusCode, JSON.stringify(r.state.body)).toBe(200);
    expect((await tmpl(id)).total).toBe(230);
  });

  it('a null unit price is refused on create and on edit, never stored as 0', async () => {
    const created = await callRoute(recurringInvoices, tokens[user]!, f.fx.companyId, 'POST', {
      templateName: 'Null price', clientId: f.fx.customerId, frequency: 'monthly', nextRunDate: '2026-12-01',
      lineItems: [std(100), { description: 'Second', quantity: 1, unitPrice: null, vatType: 'standard' }],
    }, URL);
    expect(created.state.statusCode).toBe(400);
    expect(JSON.stringify(created.state.body)).toMatch(/Line 2: unit price is required/);
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100), { ...std(200), description: 'Second' }] });
    const before = await lineText(id);
    const r = await put(f.fx.companyId, { id, lineItems: [std(100), { description: 'Second', quantity: 1, unitPrice: null, vatType: 'standard' }] });
    expect(r.state.statusCode).toBe(400);
    expect(await lineText(id)).toBe(before);
  });

  it('an edit based on an older version is a 409 and writes nothing; the current version saves; a run does not move it', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100)] });
    const loaded = await version(id);
    expect((await put(f.fx.companyId, { id, version: loaded, amountsAre: 'exclusive', lineItems: [std(100, { vatType: 'exempt' })] })).state.statusCode).toBe(200);
    expect(await version(id)).toBe(loaded + 1);
    const stale = await put(f.fx.companyId, { id, version: loaded, templateName: 'Stale', amountsAre: 'exclusive', lineItems: [std(100)] });
    expect(stale.state.statusCode).toBe(409);
    expect(body(stale).error?.details?.code).toBe('RECURRING_INVOICE_EDIT_CONFLICT');
    expect(((await tmpl(id)).line_items as Record<string, unknown>[])[0]).toMatchObject({ vatType: 'exempt' });
    // A run between loading (version v) and saving: the save based on v still goes through.
    const v = await version(id);
    await due(id);
    await inTx(f.fx, () => runRecurringInvoice(f.fx.companyId, id, f.fx.userId));
    expect(await version(id)).toBe(v);
    expect((await put(f.fx.companyId, { id, version: v, templateName: 'After run' })).state.statusCode).toBe(200);
  });

  it('a saved zero-rated line resent identical with the type exempt is stored exempt', async () => {
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100, { vatType: 'zero_rated' })] });
    expect((await put(f.fx.companyId, { id, amountsAre: 'exclusive', lineItems: [std(100, { vatType: 'exempt' })] })).state.statusCode).toBe(200);
    expect(((await tmpl(id)).line_items as Record<string, unknown>[])[0]).toMatchObject({ vatType: 'exempt', taxAmount: 0 });
  });
});

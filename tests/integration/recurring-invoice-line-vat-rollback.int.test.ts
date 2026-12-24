/**
 * A recurring invoice template edit (recurring-invoices PUT) that fails in its line rewrite leaves nothing behind: the
 * name, dates and version written by the same edit are rolled back with it (one savepoint), although the route answers
 * the failure with a 400 that COMMITs the request. The rewrite is made to fail here; the fixture is
 * helpers/recurringLineVatFixture. Disposable databases only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/neon';
import recurringInvoices from '../../pages/api/accounting/recurring-invoices';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import type { LineRevenueFixture } from './helpers/lineRevenueFixture';
import { callRoute as route } from './r035-approval.helpers';
import { versioned } from './helpers/recurringLineVatFixture';
import { URL, create, setupRecurringVat, teardownRecurringVat, tmpl } from './helpers/recurringLineVatFixture';

// The current edit page always sends the template's version (recurringInvoiceEditBasis): every PUT here does too.
const callRoute: typeof route = async (handler, token, companyId, method, b, url, ...rest) =>
  route(handler, token, companyId, method, method === 'PUT' ? await versioned(b) : b, url, ...rest);

vi.mock('@/modules/accounting/services/ar/recurringInvoiceLineVat', async (load) => ({
  ...(await load<typeof import('@/modules/accounting/services/ar/recurringInvoiceLineVat')>()),
  rearrangeTemplateLines: vi.fn(async () => { throw new Error('the line rewrite failed'); }),
}));

const describeIfDisposable = isDisposableDb() ? describe : describe.skip;
let f: LineRevenueFixture;
let tokens: Record<string, string> = {};
let user = '';

describeIfDisposable('recurring invoice PUT: a failed line rewrite rolls the whole edit back', () => {
  beforeAll(async () => { ({ f, tokens, user } = await setupRecurringVat()); }, 60_000);
  afterAll(async () => { await teardownRecurringVat(); });

  it.each([['a reorder', 100], ['a changed price', 120]])('%s with a rename whose rewrite fails: 400, and the name, version, lines and total are as before', async (_what, price) => {
    const std = (description: string, unitPrice: number) => ({ description, quantity: 1, unitPrice, vatType: 'standard' });
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std('A', 100), std('B', 50)] });
    const before = ((await sql`SELECT template_name, version, line_items::TEXT AS l FROM recurring_invoices WHERE id = ${id}::UUID`) as Record<string, unknown>[])[0]!;
    const r = await callRoute(recurringInvoices, tokens[user]!, f.fx.companyId, 'PUT',
      { id, templateName: 'Renamed', amountsAre: 'exclusive', lineItems: [std('B', 50), std('A', price)] }, URL);
    expect(r.state.statusCode).toBe(400);
    const after = ((await sql`SELECT template_name, version, line_items::TEXT AS l FROM recurring_invoices WHERE id = ${id}::UUID`) as Record<string, unknown>[])[0]!;
    expect(after).toEqual(before);
    expect(await tmpl(id)).toMatchObject({ amounts_are: 'exclusive', total: 172.5 });
  });
});

/**
 * A recurring invoice template edit (recurring-invoices PUT) answers with the template as stored, read after the write.
 * That read runs in its own savepoint: if it fails (here a real SQL error, which aborts what it runs in), the edit is
 * still committed and the answer is a success with `template: null` (the edit page then says to reload). The fixture is
 * helpers/recurringLineVatFixture. Disposable databases only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/neon';
import recurringInvoices from '../../pages/api/accounting/recurring-invoices';
import { isDisposableDb } from '../helpers/assertDisposableDb';
import type { LineRevenueFixture } from './helpers/lineRevenueFixture';
import { callRoute } from './r035-approval.helpers';
import { URL, create, setupRecurringVat, teardownRecurringVat } from './helpers/recurringLineVatFixture';

const reread = vi.hoisted(() => ({ fail: false }));
vi.mock('@/modules/accounting/services/ar/recurringInvoiceService', async (load) => {
  const real = await load<typeof import('@/modules/accounting/services/ar/recurringInvoiceService')>();
  const neon = await import('@/lib/neon');
  return {
    ...real,
    getRecurringInvoices: vi.fn(async (...args: Parameters<typeof real.getRecurringInvoices>) => {
      if (reread.fail) await neon.sql`SELECT 1 / 0`;
      return real.getRecurringInvoices(...args);
    }),
  };
});

const describeIfDisposable = isDisposableDb() ? describe : describe.skip;
let f: LineRevenueFixture;
let tokens: Record<string, string> = {};
let user = '';

describeIfDisposable('recurring invoice PUT: a failed read of the saved template keeps the edit', () => {
  beforeAll(async () => { ({ f, tokens, user } = await setupRecurringVat()); }, 60_000);
  afterAll(async () => { await teardownRecurringVat(); });

  it('the read after the write fails: 200 with template null, and the edit (name, lines, version) is stored', async () => {
    const std = (unitPrice: number) => ({ description: 'Retainer', quantity: 1, unitPrice, vatType: 'standard' });
    const id = await create(f.fx.companyId, f.fx.customerId, { lineItems: [std(100)] });
    reread.fail = true;
    try {
      const r = await callRoute(recurringInvoices, tokens[user]!, f.fx.companyId, 'PUT',
        { id, version: 1, templateName: 'Renamed', amountsAre: 'exclusive', lineItems: [std(200)] }, URL);
      expect(r.state.statusCode).toBe(200);
      expect((r.state.body as { data?: { version?: number; template?: unknown } }).data).toMatchObject({ version: 2, template: null });
    } finally { reread.fail = false; }
    const row = ((await sql`SELECT template_name, version, line_items FROM recurring_invoices WHERE id = ${id}::UUID`) as Record<string, unknown>[])[0]!;
    expect(row).toMatchObject({ template_name: 'Renamed', version: 2 });
    expect((row.line_items as Record<string, unknown>[])[0]).toMatchObject({ unitPrice: 200, vatType: 'standard' });
  });
});

/**
 * The scripted database behind the sales-order VAT suites (salesOrder*Vat.test.ts): each file vi.mocks the modules
 * (vi.mock is hoisted per file) and uses this for the world the mocked `sql` answers from and the readers of what it was
 * sent. getSalesOrder answers only for COMPANY_ID (its header read is company-scoped), as the real query does.
 */
import { vi, type MockedFunction } from 'vitest';
import { sql } from '@/lib/neon';
import { als } from '@/lib/als';

export const mockSql = sql as unknown as MockedFunction<(...args: unknown[]) => Promise<unknown[]>>;
export const COMPANY_ID = '11111111-1111-1111-1111-111111111111';
export const OTHER_COMPANY = '99999999-9999-9999-9999-999999999999';
export const ORDER_ID = '22222222-2222-2222-2222-222222222222';
export const CUSTOMER_ID = '33333333-3333-3333-3333-333333333333';

const text = (call: unknown[]) => (call[0] as readonly string[]).join('?');

export interface World {
  vatPeriod: string; customerVat: string | null;
  /** The stored order's header columns (over a draft, exclusive-less legacy default) and its item rows. */
  head: Record<string, unknown>; stored: Record<string, unknown>[];
}
const fresh = (): World => ({ vatPeriod: 'bi-monthly', customerVat: null, head: {}, stored: [] });
export const world: World = fresh();
const header = (): Record<string, unknown> => ({
  id: ORDER_ID, order_number: 'SO-00001', customer_id: CUSTOMER_ID, customer_name: 'Acme', order_date: '2026-11-11', delivery_date: null,
  reference: null, status: 'draft', subtotal: '0', tax_amount: '0', total_amount: '0', tax_rate: '15', amounts_are: null, notes: null,
  internal_notes: null, created_at: '', updated_at: '', invoice_id: null, ...world.head,
});

/** A stored item row as the table holds it. */
export const item = (o: Record<string, unknown>): Record<string, unknown> => ({
  id: `it-${String(o.line_number ?? 1)}`, sales_order_id: ORDER_ID, line_number: 1, description: 'Widget', quantity: '1', unit_price: '100',
  tax_rate: '15', line_total: '100', tax_amount: null, vat_type: null, ...o,
});

/** Fresh mocks and a registered company with an empty draft order; call in beforeEach. */
export function resetWorld(): void {
  vi.clearAllMocks();
  mockSql.mockReset();
  Object.assign(world, fresh());
  mockSql.mockImplementation(async (...call: unknown[]) => {
    const t = text(call);
    if (t.includes('FROM companies')) return [{ vat_period: world.vatPeriod, vat_system_type: null, customer_vat: world.customerVat }];
    if (t.includes('company_document_numbers')) return [{ current_number: 1, prefix: 'SO-' }];
    if (t.includes('INSERT INTO customer_sales_orders')) return [{ id: ORDER_ID }];
    if (t.includes('UPDATE customer_sales_orders')) return [{ id: ORDER_ID }];
    if (t.includes('INSERT INTO customer_invoices')) return [{ id: 'inv-1' }];
    if (t.includes('FROM customer_sales_order_items')) return world.stored;
    if (/FROM customer_sales_orders so\b/.test(t)) return call.slice(1).includes(COMPANY_ID) ? [header()] : [];
    // The refusal's re-read of the order as it is now (status, the winner's invoice id).
    if (/SELECT status, invoice_id FROM customer_sales_orders/.test(t)) return call.slice(1).includes(COMPANY_ID) ? [header()] : [];
    return [];
  });
}

/** The bound values of each INSERT into `table`, by its column list (each VALUES slot is one bound value, in order). */
export function inserted(table: string): Record<string, unknown>[] {
  return mockSql.mock.calls.filter((c) => new RegExp(`INSERT INTO ${table}\\s*\\(`).test(text(c))).map((c) => {
    const cols = new RegExp(`INSERT INTO ${table}\\s*\\(([^)]+)\\)`).exec(text(c))![1]!.split(',').map((s) => s.trim())
      .filter((col) => !['due_date_source', 'status', 'currency_code'].includes(col)); // bound as literals on the invoice inserts
    return Object.fromEntries(cols.map((col, i) => [col, c[i + 1]]));
  });
}
/** The `col = ${value}` pairs of the order header UPDATE. */
export const updatedHeader = (): Record<string, unknown> => {
  const c = mockSql.mock.calls.find((call) => text(call).includes('UPDATE customer_sales_orders SET'))!;
  const parts = c[0] as readonly string[];
  return Object.fromEntries(parts.slice(0, -1).map((p, i) => [/(\w+)\s*=\s*$/.exec(p)?.[1] ?? `?${i}`, c[i + 1]]));
};
export const itemVat = (rows: Record<string, unknown>[]) => rows.map((r) => [r.vat_type, r.unit_price, r.line_total, r.tax_amount, r.tax_rate]);
export const wrote = () => mockSql.mock.calls.some((c) => /INSERT|UPDATE|DELETE/.test(text(c)));
export const sqlText = text;

const requestCtx = { client: { query: vi.fn() }, userId: 'u1', companyId: COMPANY_ID, claims: {} } as unknown as Parameters<typeof als.run>[0];
/** The claim (claimUnderLockTimeout) needs a request transaction; `sql` is mocked, so the client only has to exist. */
export const inRequestTx = <T>(fn: () => Promise<T>): Promise<T> => als.run(requestCtx, fn);

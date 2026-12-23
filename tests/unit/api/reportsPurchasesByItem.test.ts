/** The purchases-by-item handler: row mapping, the "not linked" row, CSV, and what it asks the database for (issue #1709 gap 3). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

const { sql } = vi.hoisted(() => ({ sql: vi.fn() }));
vi.mock('@/lib/neon', () => ({ sql, default: sql }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/auth', () => ({ withAuth: (h: unknown) => h, withWriteAccess: (h: unknown) => h }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (h: unknown) => h }));

import handler from '../../../pages/api/accounting/reports/purchases-by-item';

const ROWS = [
  { kind: 'item', key_id: 'i1', item_code: 'I-1', name: 'Cable', category: 'Fibre', po_count: 2, line_count: 3, qty_ordered: '4.00', total_cost: '10.00' },
  { kind: 'unlinked', key_id: null, item_code: null, name: null, category: null, po_count: 1, line_count: 2, qty_ordered: '2.00', total_cost: '5.00' },
];

function response() {
  return { status: vi.fn().mockReturnThis(), json: vi.fn(), send: vi.fn(), setHeader: vi.fn() } as unknown as
    NextApiResponse & Record<'status' | 'json' | 'send' | 'setHeader', ReturnType<typeof vi.fn>>;
}
const call = async (query: Record<string, string> = {}, method = 'GET') => {
  const res = response();
  await handler({ method, companyId: 'c1', query: { from: '2026-04-01', to: '2026-04-30', ...query } } as unknown as NextApiRequest, res);
  return res;
};

beforeEach(() => { vi.clearAllMocks(); sql.mockResolvedValue(ROWS); });

describe('purchases-by-item', () => {
  it('scopes by company and dates, and asks only for statuses that are purchases', async () => {
    await call();
    const [strings, ...values] = sql.mock.calls[0]! as [TemplateStringsArray, ...unknown[]];
    // The value bound right after the predicate, so removing the predicate (not just any use of the company) goes red.
    const boundTo = (predicate: string) => {
      const at = strings.findIndex((s) => s.replace(/\s+/g, ' ').endsWith(predicate));
      expect(at, predicate).toBeGreaterThanOrEqual(0);
      return values[at];
    };
    expect(boundTo('po.id = poi.purchase_order_id AND po.company_id = ')).toBe('c1');
    expect(boundTo('po.order_date >= ')).toBe('2026-04-01');
    expect(boundTo('po.order_date <= ')).toBe('2026-04-30');
    expect(boundTo('po.status = ANY(')).toEqual(['approved', 'partially_received', 'received', 'closed']);
  });

  it('maps rows, and names the unlinked row with its line count', async () => {
    const res = await call();
    expect(res.json.mock.calls[0]![0].data).toEqual([
      { id: 'i1', kind: 'item', itemCode: 'I-1', name: 'Cable', category: 'Fibre', poCount: 2, qtyOrdered: 4, totalCost: 10, avgCost: 2.5 },
      { id: 'unlinked', kind: 'unlinked', itemCode: '', name: 'Not linked to a product or item (2 lines)', category: '', poCount: 1, qtyOrdered: 2, totalCost: 5, avgCost: 0 },
    ]);
  });

  it('CSV names the catalogue and leaves the unlinked average blank', async () => {
    const res = await call({ format: 'csv' });
    expect(res.send.mock.calls[0]![0].split('\n')).toEqual([
      'Catalogue,Item Code,Name,Category,PO Count,Qty Ordered,Total Cost,Avg Cost',
      'item,"I-1","Cable","Fibre",2,4,10.00,2.50',
      ',"","Not linked to a product or item (2 lines)","",1,2,5.00,',
    ]);
  });

  it('refuses another method, and answers a query failure with 400', async () => {
    expect((await call({}, 'POST')).status).toHaveBeenCalledWith(405);
    expect(sql).not.toHaveBeenCalled();
    sql.mockRejectedValue(new Error('boom'));
    expect((await call()).status).toHaveBeenCalledWith(400);
  });
});

describe('the default range is the SAST month to date', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it.each([
    ['00:30 SAST on the 1st (still the old month in UTC)', '2026-04-30T22:30:00Z', '2026-05-01', '2026-05-01'],
    ['00:30 SAST mid-month', '2026-05-14T22:30:00Z', '2026-05-01', '2026-05-15'],
    ['midday on the 1st', '2026-06-01T10:00:00Z', '2026-06-01', '2026-06-01'],
  ])('%s', async (_what, now, from, to) => {
    vi.stubEnv('TZ', 'Africa/Johannesburg');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    const res = response();
    await handler({ method: 'GET', companyId: 'c1', query: {} } as unknown as NextApiRequest, res);
    const values = sql.mock.calls[0]!.slice(1);
    expect(values.filter((v) => typeof v === 'string' && /^\d{4}-/.test(v))).toEqual([from, to]);
  });
});

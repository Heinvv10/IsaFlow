import { beforeEach, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { mockUnsafe } from '../../helpers/sqlFragmentMock';
vi.mock('@/lib/auth', () => ({ withAuth: (h: unknown) => h }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (h: unknown) => h }));
vi.mock('@/lib/logger', () => ({ log: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('@/lib/neon', () => ({ sql: Object.assign(vi.fn(), { unsafe: mockUnsafe }) }));
import { sql } from '@/lib/neon';
import handler from '../../../../../pages/api/accounting/reports-supplier-ledger';

async function get(query: Record<string, string>) {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  await handler({ method: 'GET', query: { supplierId: 's1', ...query }, companyId: 'c1' } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return res;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(sql).mockImplementation(async (strings: TemplateStringsArray) =>
    (strings.join('').includes('FROM suppliers') ? [{ name: 'Supplier' }] : []) as never);
});

it('refuses an end date before the start date, saying so, before reading anything', async () => {
  const res = await get({ dateFrom: '2026-03-02', dateTo: '2026-03-01' });
  expect(res.status).toHaveBeenCalledWith(400);
  expect(JSON.stringify(res.json.mock.calls)).toContain('The start date must be on or before the end date.');
  expect(sql).not.toHaveBeenCalled();
});

it.each([
  { dateFrom: '2026-03-01', dateTo: '2026-03-01' },
  { dateFrom: '2026-03-01', dateTo: '' },
  { dateFrom: '', dateTo: '2026-03-01' },
])('answers for one day and for an open end (%o)', async (query) => {
  expect((await get(query)).status).toHaveBeenCalledWith(200);
});

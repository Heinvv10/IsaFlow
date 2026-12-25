import { beforeEach, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { mockUnsafe } from '../../helpers/sqlFragmentMock';
vi.mock('@/lib/auth', () => ({ withAuth: (h: unknown) => h }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (h: unknown) => h }));
vi.mock('@/lib/logger', () => ({ log: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('@/lib/neon', () => ({ sql: Object.assign(vi.fn(), { unsafe: mockUnsafe }) }));
import { sql } from '@/lib/neon';
import handler from '../../../../../pages/api/accounting/supplier-statement-detail';
const supplierId = '8feca858-a00a-41ff-b71d-2b77d0dcfaa5';
const companyId = '11111111-1111-4111-9111-111111111111';
function response() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
beforeEach(() => vi.resetAllMocks());
it('loads UUID supplier history with company scoping on every query', async () => {
  vi.mocked(sql).mockImplementation(async (strings, ...values) => {
    expect(values).toContain(supplierId);
    expect(values).toContain(companyId);
    expect(strings.join('')).toContain('company_id');
    const query = strings.join('');
    if (query.includes('SELECT id, name')) return [{ id: supplierId, name: 'Supplier', email: null, phone: null }];
    if (query.includes('FROM supplier_invoices')) return [{ id: supplierId, number: 'INV-1', date: '2026-09-01', total_amount: 100, status: 'approved', present: true }];
    return [];
  });
  const res = response();
  await handler({ method: 'GET', query: { supplier_id: supplierId }, companyId } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ transactions: [expect.objectContaining({ reference: 'INV-1', balance: 100 })] }) }));
});
it.each([undefined, '123', 'invalid', [supplierId, supplierId]])('rejects malformed supplier ID %s without querying', async (id) => {
  const res = response();
  await handler({ method: 'GET', query: { supplier_id: id }, companyId } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(sql).not.toHaveBeenCalled();
});
it('applies the selected cutoff to every source', async () => {
 vi.mocked(sql).mockImplementation(async (strings,...values) => {
  const query=strings.join('');
  if(query.includes('SELECT id, name')) return [{id:supplierId,name:'Supplier'}];
  expect(values).toContain('2026-08-31');
  return [];
 });
 const res=response();
 await handler({method:'GET',query:{supplier_id:supplierId,as_at_date:'2026-08-31'},companyId} as unknown as NextApiRequest,res as unknown as NextApiResponse);
 expect(res.status).toHaveBeenCalledWith(200);
});
it.each(['2026-02-31',['2026-08-31']])('rejects invalid cutoff %s before querying',async (date)=>{
 const res=response();
 await handler({method:'GET',query:{supplier_id:supplierId,as_at_date:date},companyId} as unknown as NextApiRequest,res as unknown as NextApiResponse);
 expect(res.status).toHaveBeenCalledWith(400);
 expect(sql).not.toHaveBeenCalled();
});
const bills = (n: number) => vi.mocked(sql).mockImplementation(async (strings) => {
  const query = strings.join('');
  if (query.includes('SELECT id, name')) return [{ id: supplierId, name: 'Supplier' }];
  if (query.includes('FROM supplier_invoices')) {
    return Array.from({ length: n }, (_, i) => ({ id: String(i), number: `N-${i}`, date: '2026-09-01', total_amount: 1, status: 'approved', present: true }));
  }
  return [];
});
const statement = async () => {
  const res = response();
  await handler({ method: 'GET', query: { supplier_id: supplierId, as_at_date: '2026-09-30' }, companyId } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return { status: res.status.mock.calls[0]![0] as number, body: res.json.mock.calls[0]![0] as { data?: { transactions: unknown[] }; error?: { message: string } } };
};
it('gives a statement of 10,000 lines whole', async () => {
  bills(10_000);
  const { status, body } = await statement();
  expect([status, body.data?.transactions.length]).toEqual([200, 10_000]);
});
it('refuses a longer one in words instead of cutting it short', async () => {
  bills(10_001);
  const { status, body } = await statement();
  expect([status, body.data, body.error?.message]).toEqual([400, undefined,
    'This statement has 10,001 lines, more than the 10,000 one statement can show. Choose a shorter period on the supplier ledger report, or an earlier statement date.']);
});
it('lists every line however many there are, so the last line is the balance', async () => {
  const many = (amount: number, status: string) => Array.from({ length: 1500 }, (_, i) => (
    { id: `${status}-${String(i).padStart(4, '0')}`, number: `N-${i}`, date: '2026-09-01', total_amount: amount, status, present: true }));
  vi.mocked(sql).mockImplementation(async (strings) => {
    const query = strings.join('');
    if (query.includes('SELECT id, name')) return [{ id: supplierId, name: 'Supplier' }];
    if (query.includes('FROM supplier_invoices')) return many(10, 'approved');
    if (query.includes('FROM supplier_payments')) return many(4, 'processed');
    return [];
  });
  const res = response();
  await handler({ method: 'GET', query: { supplier_id: supplierId, as_at_date: '2026-09-30' }, companyId } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  const { transactions, summary } = (res.json.mock.calls[0]![0] as { data: { transactions: Array<{ balance: number }>; summary: { balance: number } } }).data;
  expect([transactions.length, transactions[transactions.length - 1]!.balance, summary.balance]).toEqual([3000, 9000, 9000]);
});

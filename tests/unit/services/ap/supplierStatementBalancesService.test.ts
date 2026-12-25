import { mockUnsafe } from '../../helpers/sqlFragmentMock';
import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('@/lib/neon', () => ({ sql: Object.assign(vi.fn(), { unsafe: mockUnsafe }) }));
vi.mock('@/modules/accounting/services/ap/apAgingService', () => ({ getAPAging: vi.fn() }));
import { sql } from '@/lib/neon';
import { getAPAging } from '@/modules/accounting/services/ap/apAgingService';
import { getSupplierStatementBalances } from '@/modules/accounting/services/ap/supplierStatementBalancesService';

const companyId = '11111111-1111-4111-9111-111111111111';
const doc = (supplier_id: string, total_amount: number, over: Record<string, unknown> = {}) =>
  ({ id: `${supplier_id}-${total_amount}`, supplier_id, date: '2026-09-01', total_amount, status: 'processed', present: true, ...over });
function documents(bills: unknown[], payments: unknown[], names: unknown[]) {
  vi.mocked(sql).mockImplementation(async (strings: TemplateStringsArray) => {
    const query = strings.join('?');
    if (query.includes('FROM supplier_invoices')) return bills as never;
    if (query.includes('FROM supplier_payments')) return payments as never;
    if (query.includes('FROM suppliers')) return names as never;
    return [] as never;
  });
}
beforeEach(() => vi.resetAllMocks());

it('gives the rule\'s balance beside the ageing buckets, the difference as on account', async () => {
  vi.mocked(getAPAging).mockResolvedValue([{ entityId: 's1', entityName: 'Cable Feeder', current: 5844901.36, days30: 0, days60: 0, days90: 0, days120Plus: 0, total: 5844901.36 }]);
  documents([doc('s1', 5844901.36, { status: 'approved' })], [doc('s1', 884343.6)], [{ id: 's1', name: 'Cable Feeder' }]);
  const [balance] = await getSupplierStatementBalances(companyId, '2026-09-09');
  expect(balance).toMatchObject({ current: 5844901.36, total: 5844901.36, onAccount: 884343.6, netBalance: 4960557.76 });
  expect(getAPAging).toHaveBeenCalledWith(companyId, '2026-09-09');
});

it('includes a supplier with only money on account as a credit balance, and leaves out one owed nothing', async () => {
  vi.mocked(getAPAging).mockResolvedValue([]);
  documents([], [doc('s1', 125.5), doc('s2', 40, { status: 'approved' })], [{ id: 's1', name: 'Credit supplier' }]);
  expect(await getSupplierStatementBalances(companyId, '2026-09-09'))
    .toEqual([expect.objectContaining({ entityId: 's1', entityName: 'Credit supplier', total: 0, current: 0, onAccount: 125.5, netBalance: -125.5 })]);
});

it('reads every source for this company at the cutoff', async () => {
  vi.mocked(getAPAging).mockResolvedValue([]);
  documents([], [], []);
  await getSupplierStatementBalances(companyId, '2026-08-31');
  for (const table of ['supplier_invoices', 'supplier_payments', 'credit_notes']) {
    const call = vi.mocked(sql).mock.calls.find(([strings]) => (strings as TemplateStringsArray).join('?').includes(`FROM ${table}`))!;
    expect(call.slice(1), table).toContain(companyId);
    expect(call.slice(1), table).toContain('2026-08-31');
  }
});

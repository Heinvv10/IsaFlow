/** A bill is an opening balance only on positive evidence: the take-on journal, no item lines, equity against payable. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: vi.fn() }));
import { classifyBill, type BillKindRow } from '@/modules/accounting/services/ap/supplierOpeningBill';

const roles = { payable: 'AP', equity: 'OBE' };
const row = (id: string, subtype: string | null, extra: Partial<BillKindRow> = {}): BillKindRow =>
  ({ source: 'auto_migration', has_items: false, gl_account_id: id, account_subtype: subtype, ...extra });
const ap = row('ap', null);
const equity = row('obe', null);
const expense = row('exp', 'operating_expense');

describe('classifyBill', () => {
  it('a take-on journal of equity against payable is an opening balance', () => {
    expect(classifyBill([equity, ap], roles)).toBe('opening');
    expect(classifyBill([row('x', 'opening_balance_equity'), row('y', 'payable')], { payable: null, equity: null })).toBe('opening');
  });
  it('an earlier import that posted the expense is an ordinary bill', () => {
    expect(classifyBill([expense, ap], roles)).toBe('posted');
  });
  it('a mix, or item lines beside equity, is not certain', () => {
    expect(classifyBill([equity, expense, ap], roles)).toBe('unclear');
    expect(classifyBill([row('obe', null, { has_items: true }), ap], roles)).toBe('unclear');
  });
  it('any other journal, or none, is never taken for one', () => {
    expect(classifyBill([{ ...equity, source: 'manual' }, ap], roles)).toBe('posted');
    expect(classifyBill([], roles)).toBe('posted');
  });
});

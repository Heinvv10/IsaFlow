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
  it('knows equity by the account type when the role has moved to another account', () => {
    const moved = row('old-obe', null, { account_type: 'equity' });
    expect(classifyBill([moved, ap], roles)).toBe('opening');
  });
  it('an ordinary bill with a line on an equity account, such as drawings, is an ordinary bill', () => {
    const drawings = row('drawings', null, { source: 'auto_supplier_invoice', has_items: true, account_type: 'equity' });
    expect(classifyBill([drawings, ap], roles)).toBe('posted');
    expect(classifyBill([drawings, { ...expense, source: 'auto_supplier_invoice' }, ap], roles)).toBe('posted');
  });
  it('any other journal that would put the credit on equity is refused, never taken for one', () => {
    expect(classifyBill([{ ...equity, source: 'manual' }, ap], roles)).toBe('unclear');
    expect(classifyBill([row('cap', null, { source: 'manual', account_type: 'equity' }), ap], roles)).toBe('posted');
    expect(classifyBill([{ ...expense, source: 'manual' }, ap], roles)).toBe('posted');
    expect(classifyBill([], roles)).toBe('posted');
  });
});

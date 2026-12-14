/**
 * The sales-order modal's three modes (migration 1064, the quote modal's rules mapped to the order route):
 *   Excluding VAT  the typed price, amounts_are exclusive, a vat_type per line, never a tax_rate;
 *   Including VAT  the typed (gross) price UNCHANGED, amounts_are inclusive; the stored total is the gross typed;
 *   No VAT         untyped lines, exclusive, tax_rate 0 on every line.
 * What the modal shows (formTotals) equals what the server stores for the body it sends (previewInvoiceVat reads the
 * sent vat_type / tax_rate / amounts_are, as salesOrderLineVat does). Never a tax_rate of 15. An edit sends each stored
 * line's id and type; a legacy line left at the type its rate reads as is sent with no type (kept as stored).
 */
import { describe, expect, it } from 'vitest';
import { followsUnknownDefault, keptFiguresNotice, orderBody, orderFormLines, type OrderFormLine } from '@/components/accounting/customer-sales-orders/salesOrderFormVat';
import { formTotals, lineVatTypes, type LineVatTypeOrNone } from '@/components/accounting/customer-invoices/formVat';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import { previewInvoiceVat } from '@/modules/accounting/services/ar/invoiceLineVatPricing';

const DATE = '2026-11-11';
const form = { customer_id: 'c1', order_date: DATE, delivery_date: '', reference: '', notes: '', internal_notes: '' };
const mk = (quantity: number, unitPrice: number, i = 0): OrderFormLine => ({ key: `k${i}`, description: `L${i}`, quantity, unitPrice });

const sentBody = (lines: OrderFormLine[], types: LineVatTypeOrNone[], mode: TaxMode) => {
  const built = orderBody(form, lines, mode, types);
  if ('problem' in built) throw new Error(built.problem);
  return built.body;
};
const serverTotals = (lines: OrderFormLine[], types: LineVatTypeOrNone[], mode: TaxMode) => {
  const b = sentBody(lines, types, mode);
  return previewInvoiceVat(b.items.map((l) => ({ quantity: l.quantity, unitPrice: l.unit_price, discount: 0 })),
    b.items.map((l) => l.vat_type ?? (l.tax_rate === 0 ? ('zero_rated' as const) : (() => { throw new Error('line names no VAT'); })())), DATE, b.amounts_are);
};
const sets: { name: string; lines: OrderFormLine[]; types: ('standard' | 'zero_rated' | 'exempt')[] }[] = [
  { name: '1 x R10', lines: [mk(1, 10)], types: ['standard'] },
  { name: '3 x R10', lines: [mk(3, 10)], types: ['standard'] },
  { name: '7 x R16.43 + exempt + zero-rated', lines: [mk(7, 16.43, 0), mk(2, 57.5, 1), mk(1, 9.99, 2)], types: ['standard', 'exempt', 'zero_rated'] },
];

describe('the figures the modal shows are the figures the body stores, in each mode', () => {
  for (const { name, lines, types } of sets) {
    for (const mode of ['exclusive', 'inclusive'] as const) {
      it(`${name}, ${mode}`, () => expect(serverTotals(lines, types, mode)).toEqual(formTotals(lines, types, mode, DATE)));
    }
    it(`${name}, No VAT: no VAT, total = the net typed`, () => {
      const none = types.map(() => null);
      expect(serverTotals(lines, none, 'none')).toEqual(formTotals(lines, none, 'none', DATE));
      expect(serverTotals(lines, none, 'none').tax).toBe(0);
    });
  }
});

describe('what each mode sends', () => {
  it('Excluding: the typed price, exclusive, a vat_type per line, no tax_rate', () => {
    const b = sentBody([mk(3, 10)], ['standard'], 'exclusive');
    expect(b.amounts_are).toBe('exclusive');
    expect(b.items).toEqual([{ description: 'L0', quantity: 3, unit_price: 10, lineNo: 1, vat_type: 'standard' }]);
  });
  it('Including: the gross price UNCHANGED, inclusive; 3 x R10 stores R30.00, 1 x R10 R10.00', () => {
    const b = sentBody([mk(3, 10)], ['standard'], 'inclusive');
    expect([b.amounts_are, b.items[0]!.unit_price, b.items[0]!.vat_type, 'tax_rate' in b.items[0]!]).toEqual(['inclusive', 10, 'standard', false]);
    expect(serverTotals([mk(3, 10)], ['standard'], 'inclusive').total).toBe(30);
    expect(serverTotals([mk(1, 10)], ['standard'], 'inclusive').total).toBe(10);
  });
  it('No VAT: untyped, exclusive, tax_rate 0 on every line, never a vat_type', () => {
    const b = sentBody([mk(1, 100), mk(2, 5, 1)], [null, null], 'none');
    expect(b.amounts_are).toBe('exclusive');
    expect(b.items.map((l) => [l.tax_rate, 'vat_type' in l])).toEqual([[0, false], [0, false]]);
  });
  it('never a tax_rate of 15, in any mode', () => {
    for (const mode of ['exclusive', 'inclusive', 'none'] as const) {
      expect(sentBody([mk(1, 100)], [mode === 'none' ? null : 'standard'], mode).items.some((l) => (l.tax_rate as number | undefined) === 15)).toBe(false);
    }
  });
  it('a line with no type of its own follows an exempt customer\'s default: sent exempt, not forced standard', () => {
    const lines = [mk(1, 100)];
    const types = lineVatTypes(lines, 'exempt');
    expect(sentBody(lines, types, 'exclusive').items[0]!.vat_type).toBe('exempt');
  });
});

describe('an edit', () => {
  const stored = [
    { id: 'it-1', description: 'Widget', quantity: 1, unitPrice: 100, taxRate: 15, vatType: 'standard' },
    { id: 'it-2', description: 'Rent', quantity: 1, unitPrice: 30, taxRate: 0, vatType: 'exempt' },
  ];
  it('sends each stored line\'s id and stored type (an unchanged edit keeps the stored figures)', () => {
    const lines = orderFormLines(stored);
    const b = sentBody(lines, lineVatTypes(lines, null), 'exclusive');
    expect(b.items.map((l) => [l.id, l.vat_type, l.unit_price])).toEqual([['it-1', 'standard', 100], ['it-2', 'exempt', 30]]);
  });
  it('a LEGACY line left at the type its rate reads as goes with no type (kept as stored); another type picked is sent', () => {
    const lines = orderFormLines([{ id: 'it-9', description: 'Old', quantity: 1, unitPrice: 100, taxRate: 14, vatType: null }]);
    expect(lineVatTypes(lines, null)).toEqual(['standard']);
    expect(sentBody(lines, lineVatTypes(lines, null), 'exclusive').items[0]).toEqual({ id: 'it-9', description: 'Old', quantity: 1, unit_price: 100, lineNo: 1 });
    const picked = [{ ...lines[0]!, vatType: 'exempt' }];
    expect(sentBody(picked, lineVatTypes(picked, null), 'exclusive').items[0]!.vat_type).toBe('exempt');
  });
});

describe('review round 2', () => {
  it('M1: the body carries internal_notes (not shown in the modal) as loaded', () => {
    const built = orderBody({ ...form, internal_notes: 'Call first' }, [mk(1, 10)], 'exclusive', ['standard']);
    if ('problem' in built) throw new Error(built.problem);
    expect(built.body.internal_notes).toBe('Call first');
  });

  it('M2 (round 4): the customer default unknown: a new line following it holds Save; an own or stored type does not', () => {
    const stored = orderFormLines([{ id: 'it-1', description: 'Rent', quantity: 1, unitPrice: 30, taxRate: 0, vatType: 'exempt' }]);
    const lines = [...stored, { ...mk(1, 5, 2), vatType: 'zero_rated' }];
    const built = orderBody(form, lines, 'exclusive', lineVatTypes(lines, null), { defaultUnknown: true });
    if ('problem' in built) throw new Error(built.problem);
    expect(built.body.items.map((l) => l.vat_type)).toEqual(['exempt', 'zero_rated']);
    expect(followsUnknownDefault(mk(1, 10, 3), true)).toBe(true);
    expect(followsUnknownDefault(stored[0]!, true)).toBe(false);
    expect(followsUnknownDefault(mk(1, 10, 3), false)).toBe(false);
  });

  it('L1: an unchanged edit whose date moves across a rate change says the stored figures are kept, at the stored line\'s own rate', () => {
    const loaded = orderFormLines([{ id: 'it-1', description: 'Old', quantity: 1, unitPrice: 100, taxRate: 14, vatType: 'standard' }]);
    const args = { date: '2026-11-11', loaded, lines: loaded, loadedMode: 'exclusive' as const, mode: 'exclusive' as const };
    expect(keptFiguresNotice(args)).toMatch(/keeps its stored figures at 14% VAT/);
    expect(keptFiguresNotice({ ...args, date: '2018-01-31' })).toBeNull(); // the stored rate is the date's: nothing differs
    expect(keptFiguresNotice({ ...args, lines: [{ ...loaded[0]!, unitPrice: 101 }] })).toBeNull();
    expect(keptFiguresNotice({ ...args, mode: 'inclusive' })).toBeNull();
  });

  it('L1 (round 3): an all exempt / zero-rated order moved across 2018-04-01 shows no notice (no figure differs)', () => {
    const loaded = orderFormLines([
      { id: 'it-1', description: 'Rent', quantity: 1, unitPrice: 30, taxRate: 0, vatType: 'exempt' },
      { id: 'it-2', description: 'Export', quantity: 1, unitPrice: 50, taxRate: 0, vatType: 'zero_rated' },
    ]);
    expect(keptFiguresNotice({ date: '2026-11-11', loaded, lines: loaded, loadedMode: 'exclusive', mode: 'exclusive' })).toBeNull();
  });

  it('L1 (round 3): a legacy 14% line names 14, its own rate, whatever date it is moved to', () => {
    const loaded = orderFormLines([{ id: 'it-9', description: 'Old', quantity: 1, unitPrice: 100, taxRate: 14, vatType: null }]);
    expect(keptFiguresNotice({ date: '2026-11-11', loaded, lines: loaded, loadedMode: 'exclusive', mode: 'exclusive' })).toMatch(/at 14% VAT/);
  });

  it('M1 (rounds 3-4): default unknown: a new line with no type holds Save, named by its line; a picked type clears it', () => {
    const stored = orderFormLines([
      { id: 'it-1', description: 'Widget', quantity: 1, unitPrice: 100, taxRate: 15, vatType: 'standard' },
      { id: 'it-2', description: 'Rent', quantity: 1, unitPrice: 30, taxRate: 0, vatType: 'exempt' },
    ]);
    const lines = [...stored, mk(1, 5, 3)];
    const held = orderBody(form, lines, 'exclusive', lineVatTypes(lines, null), { defaultUnknown: true });
    expect(held).toEqual({ problem: 'Pick a VAT type for line 3: the customer\'s VAT default could not be read.' });
    const picked = [...stored, { ...mk(1, 5, 3), vatType: 'standard' }];
    const ok = orderBody(form, picked, 'exclusive', lineVatTypes(picked, null), { defaultUnknown: true });
    expect('body' in ok && ok.body.items[2]!.vat_type).toBe('standard');
  });

  it('round 5: a company not registered for VAT (No VAT) is never held for an unknown customer default: its lines carry no type', () => {
    const built = orderBody(form, [mk(1, 10)], 'none', [null], { defaultUnknown: true });
    if ('problem' in built) throw new Error(built.problem);
    expect(built.body.items).toEqual([{ description: 'L0', quantity: 1, unit_price: 10, lineNo: 1, tax_rate: 0 }]);
  });
});

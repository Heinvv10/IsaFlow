/**
 * What a recurring invoice template bills after an edit, from the edit page through the save to its next run:
 *   - a line saved with a quantity or price of more than 2 decimals, left as it is, bills what the release before per-line
 *     VAT billed, to the cent, whatever else the edit changes;
 *   - a new or changed line takes at most 2 decimals and comes to at least a cent, on the page and in the API;
 *   - an edit that changes no amount (a name, a description, the date, the order) moves nothing;
 *   - an edit that does change an amount prices each line as an invoice does: a line's net and its VAT may each move a cent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ registered: true }));
vi.mock('@/lib/neon', () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => (strings.join('?').includes('FROM companies co')
    ? [{ vat_period: db.registered ? 'bi-monthly' : 'none', vat_system_type: db.registered ? 'invoice' : 'none', customer_vat: null }] : [])),
}));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/modules/accounting/services/ar/invoiceLineCodingGuard', () => ({ assertLineAccountIds: vi.fn() }));

import { bill, createRow, DATE, editRow, legacyRow, previousRelease, type PageState, type Row } from '../../helpers/recurringBilling';
import { priceRecurringLines } from '@/modules/accounting/services/ar/recurringInvoiceLineVat';
import { priceInvoiceVat } from '@/modules/accounting/services/ar/invoiceLineVatPricing';

const line = (description: string, quantity: unknown, unitPrice: unknown) => ({ description, quantity, unitPrice });
const patch = (i: number, p: Partial<PageState['lines'][number]>) => (s: PageState): PageState => ({ ...s, lines: s.lines.map((l, k) => (k === i ? { ...l, ...p } : l)) });
const CENTS = 'use a price in cents (2 decimals), or a larger quantity unit, for example 4 x R1.00 instead of 1000 x R0.004.';

beforeEach(() => { db.registered = true; });

describe('a line saved with more than 2 decimals, left as it is', () => {
  it('1 000 x R1.005, only its description changed: still R1 155.75, the price as saved', async () => {
    const saved = await editRow(legacyRow([line('Units', 1000, 1.005)]), patch(0, { description: 'Usage' }));
    expect(saved.line_items).toEqual([line('Usage', 1000, 1.005)]);
    expect(await bill(saved)).toEqual({ subtotal: 1005, tax: 150.75, total: 1155.75 });
  });

  it('1 000 x R1.004 cannot be switched to Including VAT, on the page or in the API: it still bills R1 154.60', async () => {
    const row = legacyRow([line('Units', 1000, 1.004)]);
    await expect(editRow(row, (s) => ({ ...s, mode: 'inclusive' }))).rejects.toThrow(`held: Line 1: ${CENTS}`);
    await expect(createRow([line('Units', 1000, 1.004)], { amountsAre: 'inclusive', stored: row })).rejects.toThrow(`Line 1: ${CENTS}`);
    expect(await bill(row)).toEqual({ subtotal: 1004, tax: 150.6, total: 1154.6 });
  });

  it('a price saved as the text ".005", only the template renamed: still R5.75, the row as it was', async () => {
    const row = legacyRow([line('Units', 1000, '.005')]);
    expect(await editRow(row)).toEqual(row);
    expect(await bill(row)).toEqual({ subtotal: 5, tax: 0.75, total: 5.75 });
  });

  it('beside a changed line it keeps its price and amount, in this edit and the next; both runs bill the same', async () => {
    const first = await editRow(legacyRow([line('Units', 1000, 1.004), line('Fee', 1, 100)]), patch(1, { unitPrice: 200 }));
    expect(first.line_items).toMatchObject([{ unitPrice: 1.004, amount: 1004, taxAmount: 150.6, vatType: 'standard' }, { unitPrice: 200, amount: 200, taxAmount: 30 }]);
    expect(await bill(first)).toEqual({ subtotal: 1204, tax: 180.6, total: 1384.6 });
    const next = await editRow(first, patch(1, { unitPrice: 300 }));
    expect(next.line_items[0]).toEqual(first.line_items[0]);
    expect(await bill(next)).toEqual({ subtotal: 1304, tax: 195.6, total: 1499.6 });
  });

  it('a company not registered for VAT: it keeps its amount beside a changed line, with no VAT', async () => {
    db.registered = false;
    const saved = await editRow(legacyRow([line('Units', 1000, 1.004), line('Fee', 1, 100)]), patch(1, { unitPrice: 200 }), { registered: false });
    expect(await bill(saved)).toEqual({ subtotal: 1204, tax: 0, total: 1204 });
  });

  it('its quantity or VAT type changed, or it re-typed by a header rate: held to cents', async () => {
    const lines = [line('Units', 1000, 1.004), line('Fee', 1, 100)];
    await expect(editRow(legacyRow(lines), patch(0, { quantity: 900 }))).rejects.toThrow(`held: Line 1: ${CENTS}`);
    await expect(editRow(legacyRow(lines), patch(0, { vatType: 'exempt' }))).rejects.toThrow(`held: Line 1: ${CENTS}`);
    await expect(createRow(lines, { taxRate: 0, stored: legacyRow(lines) })).rejects.toThrow(`Line 1: ${CENTS}`);
    // A second line at those figures is a new one.
    await expect(createRow([lines[0]!, ...lines], { stored: legacyRow(lines) })).rejects.toThrow(`Line 2: ${CENTS}`);
  });

  it('a figure whose number prints with an exponent can be resent as it is', async () => {
    const row = legacyRow([line('Units', 10_000_000, 0.0000001)]);
    expect((await editRow(row, patch(0, { description: 'Usage' }))).line_items).toEqual([line('Usage', 10_000_000, 0.0000001)]);
  });
});

describe('an untouched line beside any edit', () => {
  const units = (unitPrice: number, vatType?: string) => ({ ...line('Units', 1000, unitPrice), ...(vatType ? { vatType } : {}) });
  const STANDARD = { ...units(1.004, 'standard'), amount: 1004, taxAmount: 150.6, taxRate: 15 };
  const EXEMPT = { ...units(1, 'exempt'), amount: 1000, taxAmount: 0, taxRate: 0 };
  const two = (): Row => ({ line_items: [{ ...STANDARD }, { ...EXEMPT }], subtotal: 2004, tax_amount: 150.6, total_amount: 2154.6, tax_rate: 15, amounts_are: 'exclusive', client_id: 'c1' });

  it('two lines of one description, 1 000 x R1.004 standard and 1 000 x R1.00 exempt: each keeps its type and figures when it names none; changed, it names its type', async () => {
    const moved = await createRow([units(2, 'standard'), units(1.004)], { stored: two() });
    expect(moved.line_items[1]).toEqual(STANDARD);
    expect(await bill(moved)).toEqual({ subtotal: 3004, tax: 450.6, total: 3454.6 });
    expect((await createRow([units(1), units(1.004)], { stored: two() })).line_items).toEqual([EXEMPT, STANDARD]);
    expect(await bill(await createRow([units(1.004)], { stored: two() }))).toEqual({ subtotal: 1004, tax: 150.6, total: 1154.6 });
    expect(await bill(await createRow([units(1)], { stored: two() }))).toEqual({ subtotal: 1000, tax: 0, total: 1000 });
    const changed = await createRow([units(1.004), units(3, 'exempt')], { stored: two() });
    expect(changed.line_items).toEqual([STANDARD, { ...units(3, 'exempt'), amount: 3000, taxAmount: 0, taxRate: 0 }]);
    await expect(createRow([units(1.004), units(3)], { stored: two() })).rejects.toThrow('Line 2: pick the VAT type (vatType: standard, zero_rated or exempt).');
    await expect(createRow([units(3), units(1.004)], { stored: two() })).rejects.toThrow('Line 1: pick the VAT type (vatType: standard, zero_rated or exempt).');
  });

  it.each([
    ['nothing', (s: PageState) => s, [STANDARD, EXEMPT], 2154.6],
    ['the order', (s: PageState) => ({ ...s, lines: [...s.lines].reverse() }), [EXEMPT, STANDARD], 2154.6],
    ['a description', patch(1, { description: 'Usage' }), [STANDARD, { ...EXEMPT, description: 'Usage' }], 2154.6],
    ['the other price', patch(1, { unitPrice: 2 }), [STANDARD, { ...EXEMPT, unitPrice: 2, amount: 2000 }], 3154.6],
    ['the other type', patch(1, { vatType: 'standard' }), [STANDARD, { ...EXEMPT, vatType: 'standard', taxAmount: 150, taxRate: 15 }], 2304.6],
  ])('the same two lines, %s changed on the page', async (_what, change, lines, total) => {
    const saved = await editRow(two(), change);
    expect(saved.line_items).toEqual(lines);
    expect((await bill(saved)).total).toBe(total);
  });

  it('keeps its stored object: the price saved as the text ".005", a field no page knows, a quantity saved as text', async () => {
    const old = { description: 'Units', quantity: '1000', unitPrice: '.005', note: 'kept', glAccountId: 'g1' };
    const saved = await editRow(legacyRow([old, line('Fee', 1, 100)]), patch(1, { unitPrice: 200 }));
    expect(saved.line_items[0]).toEqual({ ...old, vatType: 'standard', amount: 5, taxAmount: 0.75, taxRate: 15 });
    expect(await bill(saved)).toEqual({ subtotal: 205, tax: 30.75, total: 235.75 });
    // Typed now: the next edit of the other line sets nothing on it at all.
    const next = await priceRecurringLines('co', { clientId: 'c1', date: DATE, lines: [line('Units', 1000, 0.005), { ...line('Fee', 1, 300), vatType: 'standard' }], amountsAre: 'exclusive', stored: { ...saved } });
    expect(next.plan).toEqual([{ index: 0, description: 'Units', fields: {} },
      { index: null, description: 'Fee', fields: { quantity: 1, unitPrice: 300, vatType: 'standard', amount: 300, taxAmount: 45, taxRate: 15 } }]);
  });

  it('a typed line of a company no longer registered loses its VAT fields, so it is written whole, its price as saved', async () => {
    db.registered = false;
    const p = await priceRecurringLines('co', { clientId: 'c1', date: DATE, lines: [units(1.004), units(2)], amountsAre: 'exclusive', noVat: true, taxRate: 0, stored: { ...two() } });
    expect(p.lineItems).toEqual([units(1.004), units(2)]);
    expect(p.plan).toEqual([{ index: null, description: 'Units', fields: { quantity: 1000, unitPrice: 1.004 } }, { index: null, description: 'Units', fields: { quantity: 1000, unitPrice: 2 } }]);
  });

  it('0.001 x R1 000: a name-only save leaves the row as it was; beside a changed line it still bills R1.00; changed itself, it is refused', async () => {
    const row = legacyRow([line('Units', 0.001, 1000), line('Fee', 1, 100)]);
    expect(await editRow(row)).toEqual(row);
    const saved = await editRow(row, patch(1, { unitPrice: 200 }));
    expect(saved.line_items[0]).toMatchObject({ quantity: 0.001, unitPrice: 1000, amount: 1, taxAmount: 0.15 });
    expect(await bill(saved)).toEqual({ subtotal: 201, tax: 30.15, total: 231.15 });
    await expect(editRow(row, patch(0, { unitPrice: 2000 }))).rejects.toThrow('held: Line 1: use a quantity with at most 2 decimals.');
    await expect(createRow([line('Units', 0.001, 2000), line('Fee', 1, 100)], { stored: row })).rejects.toThrow('Line 1: quantity must be at least 0.01');
  });

  it('a no-VAT template of a company not registered, sent with taxRate 0 and no noVat: kept as it is, and priced beside a changed line', async () => {
    db.registered = false;
    const lines = [line('Units', 1000, 1.004), line('Fee', 1, 100)];
    const row: Row = { line_items: lines, subtotal: 1104, tax_amount: 0, total_amount: 1104, tax_rate: 0, amounts_are: 'exclusive', client_id: 'c1' };
    expect(await createRow(lines, { taxRate: 0, stored: row })).toEqual(row);
    const saved = await createRow([lines[0]!, line('Fee', 1, 200)], { taxRate: 0, stored: row });
    expect(saved.line_items).toEqual([lines[0], line('Fee', 1, 200)]);
    expect(await bill(saved)).toEqual({ subtotal: 1204, tax: 0, total: 1204 });
    await expect(createRow(lines, { taxRate: 15, stored: row })).rejects.toThrow(`Line 1: ${CENTS}`);
    await expect(createRow([{ ...lines[0]!, vatType: 'standard' }, lines[1]!], { stored: row })).rejects.toThrow(`Line 1: ${CENTS}`);
  });
});

describe('a new or changed line', () => {
  it('an ordinary line of 2 decimals (1.5 x R0.29) is priced exactly as an invoice prices it, once its template is edited', async () => {
    const small = line('Units', 1.5, 0.29);
    const saved = await editRow(legacyRow([small, small, small, small, line('Fee', 1, 100)]), patch(4, { unitPrice: 200 }));
    const invoice = priceInvoiceVat([small, small, small, small, line('Fee', 1, 200)] as { quantity: number; unitPrice: number }[],
      { typed: true, types: Array.from({ length: 5 }, () => 'standard' as const) }, DATE, 'exclusive');
    expect(saved.line_items.map((l) => [l.amount, l.taxAmount])).toEqual(invoice.lines.map((l) => [l.amount, l.taxAmount]));
    expect(saved.line_items[0]).toMatchObject({ amount: 0.44, taxAmount: 0.07 });
    expect(await bill(saved)).toEqual({ subtotal: 201.76, tax: 30.28, total: 232.04 });
  });

  it.each([
    [1000, 1.005, CENTS], [1000, '0.004', CENTS], [1, 0.0000001, CENTS],
    [1.255, 1000, 'use a quantity with at most 2 decimals.'],
    [0.01, 0.4, 'comes to less than a cent. Enter a higher quantity or price.'],
    [0.001, 1000, 'quantity must be at least 0.01'],
  ])('%j x %j is refused by its number, in the API and on the page', async (quantity, unitPrice, why) => {
    await expect(createRow([line('Fee', 1, 100), line('Units', quantity, unitPrice)])).rejects.toThrow(`Line 2: ${why}`);
    if (quantity === 0.001) return; // the page names it by its decimals
    await expect(editRow(legacyRow([line('Fee', 1, 100), line('Units', 5, 5)]), patch(1, { quantity: Number(quantity), unitPrice: Number(unitPrice) })))
      .rejects.toThrow(`held: Line 2: ${why}`);
  });
  it('in cents is priced as an invoice prices it; "1.500" is 1.5, and a price of 0 is a line at no charge', async () => {
    const row = await createRow([line('Units', '4', '1.500'), line('Setup', 1, 0)]);
    expect(row.line_items).toMatchObject([{ quantity: 4, unitPrice: 1.5, amount: 6, taxAmount: 0.9 }, { unitPrice: 0, amount: 0 }]);
    expect(await bill(row)).toEqual({ subtotal: 6, tax: 0.9, total: 6.9 });
  });
});

/** mulberry32: a small seeded generator, so every run checks the same templates. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 1 to 5 lines: a quantity of up to 3 decimals, a price of up to 4, each a number or numeric text (".5", "1.500"). */
function templates(count: number, seed: number) {
  const rnd = seeded(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const figure = (places: number, max: number, min: number): number | string => {
    const n = Math.max(min, Number((rnd() * max).toFixed(int(places + 1))));
    const how = int(6);
    return how === 0 ? n.toFixed(places) : how === 1 ? String(n).replace(/^0\./, '.') : n;
  };
  return Array.from({ length: count }, (_, k) => ({
    lines: Array.from({ length: 1 + int(5) }, (_u, i) => line(`Line ${i}`, figure(3, [5, 40, 2000][int(3)]!, 0.01), figure(4, [2, 90, 900][int(3)]!, 0.4))),
    rate: [15, 15, 14, 0][int(4)]!, pick: int(5), k,
  }));
}
/** Edits that change no amount. */
const EDITS: ((s: PageState) => PageState)[] = [
  (s) => s,
  patch(0, { description: 'Another description' }),
  (s) => ({ ...s, lines: s.lines.map((l, i) => ({ ...l, description: `Renamed ${i}` })) }),
  (s) => ({ ...s, lines: [...s.lines].reverse() }),
  (s) => ({ ...s, lines: [...s.lines].reverse().map((l) => ({ ...l, description: `${l.description} (moved)` })) }),
];

describe('generated templates: open, rename, change a description or the order, save', () => {
  it('3 000 templates from before per-line VAT bill exactly what the previous release bills, registered or not', async () => {
    const off: unknown[] = [];
    for (const t of templates(3000, 20261223)) {
      db.registered = t.k % 7 !== 0;
      const was = previousRelease(t.lines, t.rate);
      const now = await editRow(legacyRow(t.lines, t.rate), EDITS[t.pick]!, { registered: db.registered, date: t.k % 2 ? '2027-01-31' : DATE })
        .then(bill, (e: Error) => ({ error: e.message }));
      if (JSON.stringify(now) !== JSON.stringify(was)) off.push({ k: t.k, edit: t.pick, lines: t.lines, rate: t.rate, was, now });
    }
    expect(off.slice(0, 3), `${off.length} differ`).toEqual([]);
  });

  it('500 REAL edits (one line re-entered in cents) move an old template, once, by at most a cent of net and a cent of VAT a line', async () => {
    // Lines of at least 4 cents: under that, the VAT of a line that is priced again rounds to nothing, which the save refuses.
    for (const t of templates(500, 4242).map((x) => ({ ...x, lines: x.lines.map((l) => ({ ...l, quantity: Math.max(0.1, Number(l.quantity)) })) }))) {
      const rate = t.rate === 14 ? 15 : t.rate;
      const fresh = { quantity: 3, unitPrice: 19.99 };
      const was = previousRelease(t.lines.map((l, i) => (i === 0 ? { ...l, ...fresh } : l)), rate);
      const saved = await editRow(legacyRow(t.lines, rate), patch(0, fresh));
      const now = await bill(saved);
      const moved = (f: 'subtotal' | 'tax') => Math.abs(Math.round((now[f] - was[f]) * 100));
      const why = JSON.stringify({ lines: t.lines, was, now });
      expect(moved('subtotal'), why).toBeLessThanOrEqual(t.lines.length);
      expect(moved('tax'), why).toBeLessThanOrEqual(t.lines.length);
      // Once: the next save leaves it there.
      expect(await bill(await editRow(saved)), why).toEqual(now);
    }
  });
});

/**
 * What a recurring invoice template bills after an edit, from the edit page through the save to its next run:
 *   - the unit price and quantity are kept as entered (numbers and numeric text by value) and multiplied before the one
 *     rounding to the cent on each line: 1 000 x R1.005 is R1 005.00;
 *   - an edit that changes no amount (a name, a description, the date, the order) bills exactly what it billed before: a
 *     template of the release before per-line VAT, to the cent, whatever its rate and its places;
 *   - an edit that does change an amount prices VAT on each line, as any invoice: it may move a few cents.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ registered: true }));
vi.mock('@/lib/neon', () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => (strings.join('?').includes('FROM companies co')
    ? [{ vat_period: db.registered ? 'bi-monthly' : 'none', vat_system_type: db.registered ? 'invoice' : 'none', customer_vat: null }] : [])),
}));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/modules/accounting/services/ar/invoiceLineCodingGuard', () => ({ assertLineAccountIds: vi.fn() }));

import { switchTemplateMode } from '@/components/accounting/recurringInvoices/recurringModeSwitch';
import { lineVatTypes } from '@/components/accounting/customer-invoices/formVat';
import { templateLinesBody } from '@/components/accounting/recurringInvoices/recurringFormVat';
import { bill, createRow, DATE, editRow, legacyRow, previousRelease, type PageState } from '../../helpers/recurringBilling';

const line = (description: string, quantity: unknown, unitPrice: unknown) => ({ description, quantity, unitPrice });
const describeLine = (i: number, description: string) => (s: PageState): PageState => ({ ...s, lines: s.lines.map((l, k) => (k === i ? { ...l, description } : l)) });
const toMode = (to: 'exclusive' | 'inclusive') => (s: PageState): PageState => {
  const out = switchTemplateMode(s.lines, { from: s.mode, to, date: DATE, registered: true, types: lineVatTypes(s.lines, null) });
  if ('problem' in out) throw new Error(out.problem);
  return out;
};

beforeEach(() => { db.registered = true; });

describe('a template that holds more than 2 decimals', () => {
  it('1 000 x R1.005, only the line\'s description changed: still R1 155.75, the new text stored, the price as entered', async () => {
    const row = legacyRow([line('Units', 1000, 1.005)]);
    expect(await bill(row)).toEqual({ subtotal: 1005, tax: 150.75, total: 1155.75 });
    const saved = await editRow(row, describeLine(0, 'Usage'));
    expect(saved.line_items[0]).toMatchObject({ description: 'Usage', quantity: 1000, unitPrice: 1.005 });
    expect(await bill(saved)).toEqual({ subtotal: 1005, tax: 150.75, total: 1155.75 });
  });

  it('1 000 x R1.004 switched from Excluding to Including VAT and saved: still R1 154.60', async () => {
    const saved = await editRow(legacyRow([line('Units', 1000, 1.004)]), toMode('inclusive'));
    expect(saved.amounts_are).toBe('inclusive');
    expect(await bill(saved)).toEqual({ subtotal: 1004, tax: 150.6, total: 1154.6 });
  });

  it('... and switched back before saving: the price it was loaded with, the template left as it was', async () => {
    for (const [q, p] of [[1000, 1.004], [1, 1.004], [3, 33.3333]] as const) {
      const row = legacyRow([line('Units', q, p), line('Fee', 1, 14.29)]);
      const saved = await editRow(row, (s) => toMode('exclusive')(toMode('inclusive')(s)));
      expect(saved).toEqual(row);
    }
  });

  it('a price stored as the text ".005", only the template renamed: still R5.75, the stored text kept', async () => {
    const row = legacyRow([line('Units', 1000, '.005')]);
    const saved = await editRow(row);
    expect(saved).toEqual(row);
    expect(await bill(saved)).toEqual({ subtotal: 5, tax: 0.75, total: 5.75 });
  });

  it('another line changed: the 1 000 x R1.005 line still bills R1 005.00 (the R100 fee changed to R200)', async () => {
    const row = legacyRow([line('Units', 1000, 1.005), line('Fee', 1, 100)]);
    const saved = await editRow(row, (s) => ({ ...s, lines: s.lines.map((l, i) => (i === 1 ? { ...l, unitPrice: 200 } : l)) }));
    expect(saved.line_items).toMatchObject([{ unitPrice: 1.005, amount: 1005, taxAmount: 150.75 }, { unitPrice: 200, amount: 200, taxAmount: 30 }]);
    expect(await bill(saved)).toEqual({ subtotal: 1205, tax: 180.75, total: 1385.75 });
  });

  it.each([
    ['exclusive', { subtotal: 1005, tax: 150.75, total: 1155.75 }],
    ['inclusive', { subtotal: 873.91, tax: 131.09, total: 1005 }],
  ])('a NEW %s template sent 1 000 x 1.005 through the API bills as entered; a run of it is not refused', async (amountsAre, figures) => {
    for (const price of [1.005, '1.005']) {
      const row = await createRow([{ ...line('Units', 1000, price), vatType: 'standard' }], { amountsAre });
      expect(row.line_items[0]).toMatchObject({ quantity: 1000, unitPrice: 1.005 });
      expect({ subtotal: row.subtotal, tax: row.tax_amount, total: row.total_amount }).toEqual(figures);
      expect(await bill(row)).toEqual(figures);
    }
  });

  it('the page holds a line that comes to under a cent, not a price under a cent: 1 000 x R0.004 is R4.00', async () => {
    const sent = (quantity: number) => {
      const lines = [{ key: 'a', ...line('Units', quantity, 0.004) as { description: string; quantity: number; unitPrice: number } }];
      return templateLinesBody(lines, 'exclusive', ['standard'], DATE);
    };
    expect(sent(1000)).toHaveProperty('body.lineItems.0.unitPrice', 0.004);
    expect(sent(1)).toEqual({ problem: '"Units" comes to under a cent - enter a higher price' });
    expect(await bill(await createRow([line('Units', 1000, 0.004)]))).toEqual({ subtotal: 4, tax: 0.6, total: 4.6 });
  });

  it('a company not registered for VAT: 1 000 x 1.005 is R1 005.00 with no VAT, renamed or created', async () => {
    db.registered = false;
    const row = await createRow([line('Units', 1000, 1.005)], { noVat: true, taxRate: 0 });
    expect(await bill(row)).toEqual({ subtotal: 1005, tax: 0, total: 1005 });
    expect(await bill(await editRow(row, describeLine(0, 'Usage'), { registered: false }))).toEqual({ subtotal: 1005, tax: 0, total: 1005 });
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
const TYPES = ['standard', 'zero_rated', 'exempt'] as const;

/**
 * 1 to 5 lines: a quantity of up to 3 decimals, a price of up to 4, each a number or numeric text (".5", "1.500").
 * `minQuantity` 1 keeps a line that is priced again above the cents the save refuses (a line, or its VAT, of nothing).
 */
function templates(count: number, seed: number, minQuantity = 0.01) {
  const rnd = seeded(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const figure = (places: number, max: number, min: number): number | string => {
    const p = int(places + 1);
    const n = Math.max(min, Number((rnd() * max).toFixed(p)));
    const how = int(6);
    return how === 0 ? n.toFixed(places) : how === 1 ? String(n).replace(/^0\./, '.') : n;
  };
  return Array.from({ length: count }, (_, k) => ({
    lines: Array.from({ length: 1 + int(5) }, (_u, i) => ({
      ...line(`Line ${i}`, figure(3, [5, 40, 2000][int(3)]!, minQuantity), figure(4, [2, 90, 900][int(3)]!, 0.4)), type: TYPES[int(4) % 3]!,
    })),
    rate: [15, 15, 14, 0][int(4)]!, mode: (['exclusive', 'inclusive'] as const)[int(2)]!, pick: int(5), k,
  }));
}
const plain = (l: ReturnType<typeof templates>[number]['lines']) => l.map(({ type: _t, ...x }) => x);
/** Edits that change no amount. */
const EDITS: ((s: PageState) => PageState)[] = [
  (s) => s,
  (s) => describeLine(0, 'Another description')(s),
  (s) => ({ ...s, lines: s.lines.map((l, i) => ({ ...l, description: `Renamed ${i}` })) }),
  (s) => ({ ...s, lines: [...s.lines].reverse() }),
  (s) => ({ ...s, lines: [...s.lines].reverse().map((l) => ({ ...l, description: `${l.description} (moved)` })) }),
];

describe('generated templates: open, rename, change a description or the order, save', () => {
  it('3 000 templates from before per-line VAT bill exactly what the previous release bills, registered or not', async () => {
    const off: unknown[] = [];
    for (const t of templates(3000, 20261223)) {
      db.registered = t.k % 7 !== 0;
      const lines = plain(t.lines);
      const was = previousRelease(lines, t.rate);
      const now = await editRow(legacyRow(lines, t.rate), EDITS[t.pick]!, { registered: db.registered, date: t.k % 2 ? '2027-01-31' : DATE })
        .then(bill, (e: Error) => ({ error: e.message }));
      if (JSON.stringify(now) !== JSON.stringify(was)) off.push({ k: t.k, edit: t.pick, lines, rate: t.rate, was, now });
    }
    expect(off.slice(0, 3), `${off.length} differ`).toEqual([]);
  });

  it('3 000 templates with a VAT type per line (or none) bill what each line rounds to once, before and after', async () => {
    // Whole-number arithmetic, independent of the code: quantity in thousandths x price in ten-thousandths, half up to cents.
    const cents = (q: unknown, p: unknown) => (BigInt(Math.round(Number(q) * 1e3)) * BigInt(Math.round(Number(p) * 1e4)) + 50_000n) / 100_000n;
    const off: unknown[] = [];
    let billed = 0;
    for (const t of templates(3000, 777, 1)) {
      db.registered = t.k % 5 !== 0;
      const sent = db.registered ? t.lines.map(({ type, ...l }) => ({ ...l, vatType: type })) : plain(t.lines);
      const row = await createRow(sent, db.registered ? { amountsAre: t.mode } : { noVat: true, taxRate: 0 });
      let [net, vat] = [0n, 0n];
      t.lines.forEach((l) => {
        const c = cents(l.quantity, l.unitPrice);
        const rated = db.registered && l.type === 'standard';
        const v = !rated ? 0n : t.mode === 'inclusive' ? (c * 30n + 115n) / 230n : (c * 30n + 100n) / 200n;
        vat += v; net += db.registered && t.mode === 'inclusive' ? c - v : c;
      });
      const want = { subtotal: Number(net) / 100, tax: Number(vat) / 100, total: Number(net + vat) / 100 };
      const before = await bill(row);
      const after = await editRow(row, EDITS[t.pick]!, { registered: db.registered }).then(bill, (e: Error) => ({ error: e.message }));
      billed += 1;
      if (JSON.stringify([before, after]) !== JSON.stringify([want, want])) off.push({ k: t.k, edit: t.pick, sent, mode: t.mode, want, before, after });
    }
    expect(billed).toBe(3000);
    expect(off.slice(0, 3), `${off.length} differ`).toEqual([]);
  });

  it('a REAL change (a line\'s price) may move an old template a few cents: VAT is then rounded on each line, as on any invoice', async () => {
    let worst = 0;
    for (const t of templates(1500, 4242, 1)) {
      const lines = plain(t.lines);
      const rate = t.rate === 14 ? 15 : t.rate;
      const changed = lines.map((l, i) => (i === 0 ? { ...l, unitPrice: Number(l.unitPrice) + 1 } : l));
      const was = previousRelease(changed, rate).total;
      const now = (await bill(await editRow(legacyRow(lines, rate), (s) => ({ ...s, lines: s.lines.map((l, i) => (i === 0 ? { ...l, unitPrice: l.unitPrice + 1 } : l)) })))).total;
      const moved = Math.abs(Math.round((now - was) * 100));
      worst = Math.max(worst, moved);
      expect(moved, JSON.stringify({ changed, was, now })).toBeLessThanOrEqual(lines.length + 1);
    }
    expect(worst).toBeGreaterThan(0);
  });
});

/**
 * A line sent WITHOUT a VAT type on an edit of a template with a type on each line, through the save's own pricing: it
 * keeps the type of the one stored line it is (the same description, quantity and price, no other stored or sent line
 * alike); every other one is asked for its type by its number. The order of the lines never decides anything.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ registered: true, reads: 0, flipAfterFirst: false }));
vi.mock('@/lib/neon', () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => {
    if (!strings.join('?').includes('FROM companies co')) return [];
    const registered = db.registered;
    db.reads += 1;
    if (db.flipAfterFirst) db.registered = !db.registered;
    return [{ vat_period: registered ? 'bi-monthly' : 'none', vat_system_type: registered ? 'invoice' : 'none', customer_vat: null }];
  }),
}));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/modules/accounting/services/ar/invoiceLineCodingGuard', () => ({ assertLineAccountIds: vi.fn() }));

import { DATE, legacyRow, type Row } from '../../helpers/recurringBilling';
import { priceRecurringLines } from '@/modules/accounting/services/ar/recurringInvoiceLineVat';

type Line = { description: string; quantity: number; unitPrice: number; vatType?: string };
const line = (description: string, unitPrice: number, vatType?: string, quantity = 1): Line => ({ description, quantity, unitPrice, ...(vatType ? { vatType } : {}) });
const cents = (n: number): number => Math.round(n * 100) / 100;

/** A template stored with these typed lines, excluding VAT. */
function typedRow(lines: readonly Line[]): Row {
  const items = lines.map((l) => {
    const [amount, taxRate] = [cents(l.quantity * l.unitPrice), l.vatType === 'standard' ? 15 : 0];
    return { ...l, amount, taxAmount: cents(amount * taxRate / 100), taxRate };
  });
  const sum = (f: 'amount' | 'taxAmount') => cents(items.reduce((s, l) => s + l[f], 0));
  return { line_items: items, subtotal: sum('amount'), tax_amount: sum('taxAmount'), total_amount: cents(sum('amount') + sum('taxAmount')),
    tax_rate: Math.max(...items.map((l) => l.taxRate)), amounts_are: 'exclusive', client_id: 'c1' };
}

interface Answer { code: string; line?: string; subtotal?: number; tax?: number; kept?: boolean }
/** What the save answers: its figures, or the refusal's code and the line it names. */
const save = (stored: Row, lines: readonly Line[], extra: { taxRate?: number } = {}): Promise<Answer> =>
  priceRecurringLines('co', { clientId: 'c1', date: DATE, lines, amountsAre: 'exclusive', stored: { ...stored }, ...extra }).then(
    (p) => ({ code: 'saved', subtotal: p.subtotal, tax: p.tax, kept: p.kept }),
    (e: Error & { code?: string }) => ({ code: e.code ?? e.name, line: e.message }),
  );
const ask = (n: number): Answer => ({ code: 'INVOICE_LINE_VAT_REFUSED', line: `Line ${n}: pick the VAT type (vatType: standard, zero_rated or exempt).` });

beforeEach(() => { db.registered = true; db.reads = 0; db.flipAfterFirst = false; });

describe('a line sent with no VAT type', () => {
  const FEE = [line('Fee', 100, 'exempt')];
  const ALIKE = [line('Fee', 100, 'standard'), line('Fee', 100, 'exempt')];
  const MIXED = [line('Fee', 100, 'exempt'), line('Rent', 200, 'standard')];

  it.each<[string, Line[], Line[], Answer, Answer]>([
    ['one stored fee, two sent at two other prices', FEE, [line('Fee', 200), line('Fee', 300)], ask(1), ask(1)],
    ['one stored fee, sent as it is beside a new price', FEE, [line('Fee', 100), line('Fee', 200)], ask(2), ask(1)],
    ['one stored fee, sent twice', FEE, [line('Fee', 100), line('Fee', 100)], ask(1), ask(1)],
    ['one stored fee, sent twice, one with its type', FEE, [line('Fee', 100, 'exempt'), line('Fee', 100)], ask(2), ask(1)],
    ['two stored alike, one sent with another type, and a new line', ALIKE, [line('Fee', 100), line('Fee', 100, 'zero_rated'), line('Service', 50, 'standard')], ask(1), ask(3)],
    ['two stored alike, both sent', ALIKE, [line('Fee', 100), line('Fee', 100)], ask(1), ask(1)],
    ['two stored alike, one sent', ALIKE, [line('Fee', 100)], ask(1), ask(1)],
    ['two stored alike of ONE type, both sent', [FEE[0]!, FEE[0]!], [line('Fee', 100), line('Fee', 100)], ask(1), ask(1)],
    ['a changed quantity', MIXED, [line('Rent', 200), line('Fee', 100, undefined, 2)], ask(2), ask(1)],
    ['another description', MIXED, [line('Rent', 200), line('Charge', 100)], ask(2), ask(1)],
    ['a new line', MIXED, [line('Rent', 200), line('Fee', 100), line('New', 50)], ask(3), ask(1)],
  ])('%s: asked for its type, in both orders', async (_what, stored, sent, forward, back) => {
    expect(await save(typedRow(stored), sent)).toEqual(forward);
    expect(await save(typedRow(stored), [...sent].reverse())).toEqual(back);
  });

  it.each<[string, Line[], Omit<Answer, 'code'>]>([
    ['every line as stored', [line('Rent', 200), line('Fee', 100)], { subtotal: 300, tax: 30, kept: true }],
    ['one of them removed', [line('Fee', 100)], { subtotal: 100, tax: 0, kept: false }],
    ['beside a changed line that names its type', [line('Rent', 250, 'standard'), line(' fee', 100)], { subtotal: 350, tax: 37.5, kept: false }],
    ['beside a new line that names its type', [line('Rent', 200), line('Fee', 100), line('New', 50, 'standard')], { subtotal: 350, tax: 37.5, kept: false }],
  ])('%s: it keeps its own, in both orders', async (_what, sent, figures) => {
    for (const lines of [sent, [...sent].reverse()]) expect(await save(typedRow(MIXED), lines)).toEqual({ code: 'saved', ...figures });
  });

  it('a template without types, or a company not registered for VAT, is not asked', async () => {
    const legacy = legacyRow([line('Fee', 100), line('Fee', 100)] as unknown as Record<string, unknown>[]);
    expect(await save(legacy, [line('Fee', 100), line('Fee', 300)])).toEqual({ code: 'saved', subtotal: 400, tax: 60, kept: false });
    db.registered = false;
    expect(await save(typedRow(ALIKE), [line('Fee', 100), line('Fee', 100)])).toEqual({ code: 'saved', subtotal: 200, tax: 15, kept: true });
    expect(await save(typedRow(ALIKE), [line('Fee', 300)])).toEqual({ code: 'saved', subtotal: 300, tax: 0, kept: false });
  });
});

describe('the order the lines are sent in', () => {
  /** mulberry32: a small seeded generator, so every run checks the same templates. */
  function seeded(seed: number): (n: number) => number {
    let a = seed;
    return (n) => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
  }
  const TYPES = ['standard', 'zero_rated', 'exempt'];
  /** From a small pool, so lines often come out alike; one of the prices has 3 decimals (a line saved before that was refused). */
  const pool = (int: (n: number) => number): Line => {
    const [quantity, unitPrice] = [[1, 10], [1, 20.55], [3, 33.33], [1000, 1.004]][int(4)]!;
    return line(['Fee', 'Rent'][int(2)]!, unitPrice!, TYPES[int(3)], quantity);
  };
  const plain = (l: Line): Line => line(l.description, l.unitPrice, undefined, l.quantity);
  /** The lines sent for a stored one: as it is with or without its type, removed, doubled, at another price, type or description. */
  const edited = (l: Line, int: (n: number) => number): Line[] => {
    switch (int(12)) {
      case 0: return [];
      case 1: return [l, plain(l)];
      case 2: return [l, l];
      case 3: return [{ ...l, unitPrice: 45.5 }];
      case 4: return [{ ...plain(l), unitPrice: 45.5 }];
      case 5: return [{ ...l, vatType: TYPES[int(3)]! }];
      case 6: return [{ ...l, description: 'Charge' }];
      case 7: case 8: case 9: return [plain(l)];
      default: return [l];
    }
  };
  /** The answer without the line number a refusal names, which moves with the line. */
  const unnamed = ({ code, subtotal, tax, kept }: Answer): Answer => ({ code, subtotal, tax, kept });
  const shuffled = (lines: readonly Line[], int: (n: number) => number): Line[] => {
    const out = [...lines];
    for (let i = out.length - 1; i > 0; i -= 1) { const j = int(i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; }
    return out;
  };

  it('never changes the figures or the answer: 400 generated edits, each in 5 orders', async () => {
    const int = seeded(20261223);
    const seen: Record<string, number> = {};
    for (let k = 0; k < 400; k += 1) {
      const stored = Array.from({ length: 1 + int(4) }, () => pool(int));
      const sent = stored.flatMap((l) => edited(l, int));
      if (int(3) === 0 || sent.length === 0) sent.push({ ...pool(int), description: 'New' });
      // One in eight is sent the older way: no types, one header rate.
      const headerRate = int(8) === 0;
      const lines = headerRate ? sent.map(plain) : sent;
      const extra = headerRate ? { taxRate: [0, 15][int(2)]! } : {};
      const answer = unnamed(await save(typedRow(stored), lines, extra));
      for (let n = 0; n < 5; n += 1) {
        const order = shuffled(lines, int);
        expect(unnamed(await save(typedRow(stored), order, extra)), JSON.stringify({ stored, lines, order, extra })).toEqual(answer);
      }
      const key = (l: Line) => JSON.stringify([l.description, l.quantity, l.unitPrice]);
      const once = (all: readonly Line[], l: Line) => all.filter((o) => key(o) === key(l)).length === 1;
      const asked = !headerRate && lines.some((l) => !l.vatType && !(once(lines, l) && once(stored, l)));
      expect(answer.code === 'INVOICE_LINE_VAT_REFUSED', JSON.stringify({ stored, lines })).toBe(asked);
      const what = answer.code === 'saved' ? (answer.kept ? 'kept' : 'priced') : asked ? 'asked' : 'refused';
      seen[what] = (seen[what] ?? 0) + 1;
    }
    for (const what of ['kept', 'priced', 'asked', 'refused']) expect(seen[what] ?? 0, JSON.stringify(seen)).toBeGreaterThan(10);
  });
});

describe('the VAT registration is read once per save', () => {
  const stored = () => typedRow([line('Fee', 100, 'exempt')]);
  const untyped = [line('Fee', 100), line('New', 50)];

  it('a registration that changes after the first read cannot let an untyped line through the check and then price it', async () => {
    db.registered = false;
    db.flipAfterFirst = true;
    expect(await save(stored(), untyped)).toEqual({ code: 'saved', subtotal: 150, tax: 0, kept: false });
    expect(db.reads).toBe(1);
  });

  it('read as registered the first time, the line is asked for and nothing is read again', async () => {
    db.flipAfterFirst = true;
    expect(await save(stored(), untyped)).toEqual(ask(2));
    expect(db.reads).toBe(1);
  });
});


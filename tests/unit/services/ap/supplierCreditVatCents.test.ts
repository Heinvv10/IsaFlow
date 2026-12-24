/** VAT to the cent on a bill: rounding per line must never leave a full credit refused, nor a cent uncredited. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: vi.fn() }));
import { noteVatOnBill, vatOn } from '@/modules/accounting/services/ap/supplierCreditVatCents';
import { overBillProblem, type BillLeft } from '@/modules/accounting/services/ap/supplierCreditNoteRules';
import { journalFingerprint } from '@/modules/accounting/services/ap/supplierCreditNoteJournal';

const creditDate = '2026-06-10';
const c = (rand: number) => Math.round(rand * 100);
const leftOf = (net: number, vat: number): BillLeft => ({ net, vat, gross: net + vat, headerVat: vat > 0, billDate: creditDate });

/** Credits a whole bill in notes, each a list of line amounts in cents; the VAT and net left at the end, in cents. */
function creditAll(netCents: number, notes: number[][]): { refused: string | null; net: number; vat: number } {
  let net = netCents;
  let vat = c(vatOn(netCents / 100, 15));
  for (const lines of notes) {
    const note = { net: lines.reduce((s, l) => s + l, 0) / 100, vat: lines.reduce((s, l) => s + c(vatOn(l / 100, 15)), 0) / 100, creditDate };
    const left = leftOf(net / 100, vat / 100);
    const taken = noteVatOnBill(left, note, lines.length);
    const refused = overBillProblem(left, { ...note, vat: taken, hasAccount: false });
    if (refused) return { refused, net, vat };
    net -= c(note.net);
    vat -= c(taken);
  }
  return { refused: null, net, vat };
}

describe('noteVatOnBill', () => {
  it('R99.90 plus R14.99 VAT credited in three notes of R33.30: the third takes the R4.99 that is left', () => {
    expect(creditAll(9990, [[3330], [3330], [3330]])).toEqual({ refused: null, net: 0, vat: 0 });
    expect(creditAll(9990, [[3330, 3330, 3330]])).toEqual({ refused: null, net: 0, vat: 0 });
  });

  it('every full credit in two or three parts ends at exactly zero', () => {
    let seed = 7;
    const next = (below: number) => { seed = (seed * 48271) % 2147483647; return seed % below; };
    const bad: string[] = [];
    for (let i = 0; i < 20000; i++) {
      const net = 3 + next(i % 2 ? 100000 : 2000);
      const first = 1 + next(net - 2);
      const second = 1 + next(net - first - 1);
      const parts = i % 3 === 0 ? [first, net - first] : [first, second, net - first - second];
      // A line under 4c carries no VAT at all, and a note given no VAT is left as it is.
      if (parts.some((p) => p < 4)) continue;
      for (const notes of [parts.map((p) => [p]), [parts]]) {
        const out = creditAll(net, notes);
        if (out.refused || out.net !== 0 || out.vat !== 0) bad.push(`${net}:${JSON.stringify(notes)}`);
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it('changes nothing beyond one cent a line, nor a note given no VAT, nor a part credit below the cap', () => {
    const left = leftOf(100, 14.99);
    expect(noteVatOnBill(left, { net: 100, vat: 15.01, creditDate }, 1)).toBe(15.01);
    expect(noteVatOnBill(left, { net: 100, vat: 15.01, creditDate }, 2)).toBe(14.99);
    expect(noteVatOnBill(left, { net: 100, vat: 0, creditDate }, 3)).toBe(0);
    expect(noteVatOnBill(left, { net: 50, vat: 14.98, creditDate }, 1)).toBe(14.98);
    // A note given no VAT stays at none, however few cents of the bill's VAT are left.
    expect(noteVatOnBill({ net: 10, vat: 0.02, lines: 3 }, { net: 10, vat: 0, creditDate }, 1)).toBe(0);
  });

  it('a note above what is left of the bill keeps the VAT on what is above it', () => {
    expect(noteVatOnBill(leftOf(100, 15), { net: 200, vat: 30, creditDate }, 1)).toBe(30);
  });

  it('a full credit allows a cent for each line of the bill as well as of the note, and no more', () => {
    const left = { net: 99.9, vat: 14.97, lines: 3 };
    expect(noteVatOnBill(left, { net: 99.9, vat: 15.01, creditDate }, 1)).toBe(14.97);
    expect(noteVatOnBill(left, { net: 99.9, vat: 15.02, creditDate }, 1)).toBe(15.02);
  });
});

describe('journalFingerprint', () => {
  it('on a note linked to a bill, another cost centre on a line is another journal', () => {
    const line = { glAccountId: 'a', debit: 0, credit: 100 };
    expect(journalFingerprint([{ ...line, cc1Id: 'x' }], true)).not.toBe(journalFingerprint([{ ...line, cc1Id: 'y' }], true));
    expect(journalFingerprint([{ ...line, cc1Id: 'x' }], false)).toBe(journalFingerprint([{ ...line, cc1Id: 'y' }], false));
  });
});

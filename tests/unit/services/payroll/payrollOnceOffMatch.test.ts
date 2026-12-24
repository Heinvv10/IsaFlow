/** Which once-offs a line without ids paid: it says it cannot tell rather than pick one. */
import { describe, expect, it } from 'vitest';
import { matchUnmarkedLine, type OnceOffRow, type UnmarkedLine } from '@/modules/accounting/services/payroll/payrollOnceOffMatch';
import type { ComponentBreakdownItem } from '@/modules/accounting/services/payroll/payrollTypesBreakdown';

const AT = 1_000;
const row = (id: string, over: Partial<OnceOffRow> = {}): OnceOffRow => ({
  id, componentId: 'c', amount: 120, from: '2026-02-03', to: '2026-02-28', createdAt: 1, supersededAt: null, inferred: false, ...over,
});
const item = (amount = 120, over: Partial<ComponentBreakdownItem> = {}): ComponentBreakdownItem =>
  ({ componentId: 'c', componentName: 'Allowance', amount, onceOff: true, ...over }) as ComponentBreakdownItem;
const line = (items: ComponentBreakdownItem[], over: Partial<UnmarkedLine> = {}): UnmarkedLine =>
  ({ start: '2026-02-01', end: '2026-02-28', version: 23, calculatedAt: AT, items, ...over });
const match = (items: ComponentBreakdownItem[], rows: OnceOffRow[], over: Partial<UnmarkedLine> = {}, elsewhere: string[] = []) => {
  const found = matchUnmarkedLine(line(items, over), rows, new Set(elsewhere));
  return { paid: found.paid.sort(), unclear: found.unclear.map((u) => u.id).sort() };
};

/** Two rows a package replaced before the run was calculated. */
const A = row('a', { to: '2026-02-09', supersededAt: 500 });
const B = row('b', { from: '2026-02-10', to: '2026-02-25', supersededAt: 600 });

describe('matchUnmarkedLine', () => {
  it('cannot tell which of two replaced rows one item paid, and carries both dates with each', () => {
    const found = matchUnmarkedLine(line([item()]), [A, B], new Set());
    expect(found).toEqual({ paid: [], unclear: [
      { id: 'a', dates: ['2026-02-03', '2026-02-10'], paid: 1 }, { id: 'b', dates: ['2026-02-03', '2026-02-10'], paid: 1 },
    ] });
  });

  it('tells equal amounts apart by the hours, days or km the line kept', () => {
    const at = (id: string, quantity: number, from = '2026-02-03', over: Partial<OnceOffRow> = {}) => row(id, { from, quantity, unit: 'km', ...over });
    const [a, b] = [at('a', 20), at('b', 25, '2026-02-10')];
    const kept = (quantity: number) => item(120, { quantity, quantityUnit: 'km' });
    expect(match([kept(25)], [a, b])).toEqual({ paid: ['b'], unclear: [] });
    expect(match([kept(20), kept(25)], [a, b, at('c', 30, '2026-02-12')])).toEqual({ paid: ['a', 'b'], unclear: [] });
    // Two alike stay a pair; the third, of another distance, is not asked about.
    expect(match([kept(20)], [a, b, at('c', 20, '2026-02-12')])).toEqual({ paid: [], unclear: ['a', 'c'] });
    // The unit and the overtime multiplier count too.
    expect(match([item(120, { quantity: 8, quantityUnit: 'hour', rateMultiplier: 2 })], [
      row('a', { quantity: 8, unit: 'hour', multiplier: 1.5 }), row('b', { quantity: 8, unit: 'hour', multiplier: 2 })])).toEqual({ paid: ['b'], unclear: [] });
    // A distance no row carries now (changed since), or fewer rows with it than items: the amount alone decides, as before.
    expect(match([kept(99)], [a, b])).toEqual({ paid: [], unclear: ['a', 'b'] });
    expect(match([kept(20), kept(20)], [a, b])).toEqual({ paid: ['a', 'b'], unclear: [] });
  });

  it('carries each one\'s hours, days or km, in date order, only where they differ and the line kept none', () => {
    const [a, b] = [row('a', { quantity: 20, unit: 'km' }), row('b', { from: '2026-02-10', quantity: 25, unit: 'km' })];
    expect(matchUnmarkedLine(line([item()]), [b, a], new Set()).unclear.map((u) => [u.id, u.dates, u.measures])).toEqual([
      ['a', ['2026-02-03', '2026-02-10'], [{ quantity: 20, unit: 'km' }, { quantity: 25, unit: 'km' }]],
      ['b', ['2026-02-03', '2026-02-10'], [{ quantity: 20, unit: 'km' }, { quantity: 25, unit: 'km' }]],
    ]);
    expect(matchUnmarkedLine(line([item()]), [a, { ...b, quantity: 20 }], new Set()).unclear.map((u) => u.measures)).toEqual([undefined, undefined]);
  });

  it('holds as many rows as the line has items', () => {
    expect(match([item(), item()], [A, B])).toEqual({ paid: ['a', 'b'], unclear: [] });
    expect(match([item(), item()], [row('a'), row('b', { from: '2026-02-10' })])).toEqual({ paid: ['a', 'b'], unclear: [] });
  });

  it('takes the row no package had replaced before a replaced one', () => {
    expect(match([item()], [A, row('b', { from: '2026-02-10' })])).toEqual({ paid: ['b'], unclear: [] });
    // Cut after the calculation: the run read it whole.
    expect(match([item()], [A, row('b', { from: '2026-02-10', to: '2026-02-11', supersededAt: AT + 1 })])).toEqual({ paid: ['b'], unclear: [] });
  });

  it('cannot tell among more unreplaced rows than items, or among rows from before supersedes were recorded', () => {
    expect(match([item()], [row('a'), row('b', { from: '2026-02-10' })])).toEqual({ paid: [], unclear: ['a', 'b'] });
    expect(match([item()], [row('a', { inferred: true }), row('b', { from: '2026-02-10', inferred: true })])).toEqual({ paid: [], unclear: ['a', 'b'] });
  });

  it('takes the recorded row before one that may have been replaced without a mark', () => {
    expect(match([item()], [row('a', { inferred: true }), row('b', { from: '2026-02-10' })])).toEqual({ paid: ['b'], unclear: [] });
  });

  it('reads the two items of one km row as one amount', () => {
    const km = { reimbursiveTravel: true };
    expect(match([item(100, { ...km, quantity: 20 }), item(50, km)], [row('a', { amount: 150 })])).toEqual({ paid: ['a'], unclear: [] });
  });

  it('keeps a replaced row cancelled since among those it could be, and leaves out an entry cancelled unreplaced', () => {
    const cancelled = { to: '2026-02-09' as const, from: '2026-02-10' };
    expect(match([item()], [A, row('b', { ...cancelled, supersededAt: 600 })])).toEqual({ paid: [], unclear: ['a', 'b'] });
    expect(match([item()], [A, row('b', cancelled)])).toEqual({ paid: ['a'], unclear: [] });
  });

  it('leaves out rows entered after the calculation, dated after the run, or paid by name elsewhere', () => {
    expect(match([item()], [row('a'), row('b', { createdAt: AT + 1 })])).toEqual({ paid: ['a'], unclear: [] });
    expect(match([item()], [row('a'), row('b', { from: '2026-03-02', to: '2026-03-31' })])).toEqual({ paid: ['a'], unclear: [] });
    expect(match([item()], [row('a'), row('b')], {}, ['b'])).toEqual({ paid: ['a'], unclear: [] });
  });

  it('takes a row cut after the calculation as one the run read whole, though its window now ends before the run does', () => {
    const cut = row('b', { from: '2026-01-15', to: '2026-02-05', supersededAt: AT + 1 });
    expect(match([item()], [A, cut])).toEqual({ paid: ['b'], unclear: [] });
  });

  it('leaves out a row the calculation did not read: begun before the run and ended before its last day', () => {
    const older = row('b', { from: '2026-01-15', to: '2026-02-05' });
    expect(match([item()], [row('a'), older])).toEqual({ paid: ['a'], unclear: [] });
  });

  it('gives a costed item what the exact amounts left', () => {
    const costed = item(75, { percentOfRfi: 0.05 });
    expect(match([costed, item()], [row('a'), row('b', { amount: 0 })])).toEqual({ paid: ['a', 'b'], unclear: [] });
  });

  it('matches by amount and component, and ignores items that are not once-offs or already name their row', () => {
    expect(match([item(150)], [row('a'), row('b', { amount: 150 })])).toEqual({ paid: ['b'], unclear: [] });
    expect(match([item()], [row('a', { componentId: 'd' })])).toEqual({ paid: [], unclear: [] });
    expect(match([item(120, { onceOff: false }), item(120, { assignmentId: 'z' })], [row('a')])).toEqual({ paid: [], unclear: [] });
  });
});

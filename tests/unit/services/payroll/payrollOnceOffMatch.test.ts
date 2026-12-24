/** Which once-offs a line without ids paid: it says it cannot tell rather than pick one. */
import { describe, expect, it } from 'vitest';
import { enteredAgain, matchUnmarkedLine, type OnceOffRow, type UnmarkedLine } from '@/modules/accounting/services/payroll/payrollOnceOffMatch';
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
      { id: 'a', dates: ['2026-02-03', '2026-02-10'] }, { id: 'b', dates: ['2026-02-03', '2026-02-10'] },
    ] });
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

describe('enteredAgain', () => {
  const rows = (over: Partial<OnceOffRow>) => [B, row('new', { from: '2026-03-02', to: '2026-03-31', createdAt: AT + 1, ...over })];

  it('is a later entry of the same component and amount, made after that run', () => {
    expect(enteredAgain('b', line([item()]), rows({}))).toBe(true);
  });

  it.each<[string, Partial<OnceOffRow>]>([
    ['another amount', { amount: 121 }], ['another component', { componentId: 'd' }], ['dated in the run\'s days', { from: '2026-02-20' }],
    ['entered before the run', { createdAt: 1 }], ['cancelled', { to: '2026-03-01' }], ['replaced', { supersededAt: AT + 2 }],
  ])('is not one with %s', (_what, over) => {
    expect(enteredAgain('b', line([item()]), rows(over))).toBe(false);
  });
});

/** Wave 7 FW2 (review round 2): what a line says of the rows a final run at the old frequency covered, by what it paid. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: Object.assign(vi.fn(async () => []), { unsafe: (text: string) => text }) }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { amountDue, leftOutWarnings, type LeftOutRow } from '@/modules/accounting/services/payroll/payrollPaidAtOldFrequency';
import type { EmployeeComponent } from '@/modules/accounting/services/payroll/payrollTypes';

const row = (id: string, paid: number, over: Partial<LeftOutRow> = {}): LeftOutRow => ({
  assignmentId: `row ${id}`, componentId: id, name: `Allowance ${id}`, code: '3713', componentType: 'earning', lastDay: '2026-02-28',
  runs: [{ frequency: 'monthly', year: 2026, month: 2, start: '2026-02-01', end: '2026-02-28', paid }], ...over,
});
const weeks = (...paid: [number, number]): LeftOutRow['runs'] => [
  { frequency: 'weekly', year: 2026, month: 2, start: '2026-02-15', end: '2026-02-21', paid: paid[0] },
  { frequency: 'weekly', year: 2026, month: 2, start: '2026-02-22', end: '2026-02-28', paid: paid[1] },
];
const said = (rows: LeftOutRow[], due: Array<[string, number | null]>) => leftOutWarnings(rows, new Map(due)).map((r) => [r.code, r.message.replace(/\s/g, ' ')] as const);
const PAID = 'COMPONENT_PAID_AT_OLD_FREQUENCY';
const PART = 'COMPONENT_PART_PAID_AT_OLD_FREQUENCY';

describe('leftOutWarnings', () => {
  it('nothing left out: nothing said', () => expect(said([], [])).toEqual([]));

  it('paid what its rows come to, to the cent, or not comparable: paid to the last day', () => {
    for (const due of [500, 500.004, null]) {
      const [[code, message], ...more] = said([row('A', 500)], [['A', due]]) as [readonly [string, string]];
      expect([code, more]).toEqual([PAID, []]);
      expect(message).toContain('Allowance A (ended 28 Feb 2026) is not on this line: the monthly run already paid it to the last day.');
    }
  });

  it('paid less: both amounts, no claim that it was paid in full, and the once-off that pays the rest', () => {
    const got = said([row('A', 500), row('B', 70)], [['A', 800], ['B', 70]]);
    expect(got.map(([code]) => code)).toEqual([PAID, PART]);
    expect(got[0]![1]).not.toContain('Allowance A');
    expect(got[1]![1]).toMatch(/^Allowance A \(ended 28 Feb 2026\) is not on this line: the monthly run for 1–28 Feb 2026 covered those days\. It paid R ?500[.,]00 .* come to R ?800[.,]00 /);
    expect(got[1]![1]).toMatch(/If the R ?300[.,]00 difference is owed, add it as a once-off of this component dated 1 Mar 2026 or later/);
    expect(got[1]![1]).not.toContain('last day');
  });

  it('two rows of one component: one message with the component\'s two amounts', () => {
    const got = said([row('A', 500), row('A', 500, { assignmentId: 'second' })], [['A', 800]]);
    expect(got).toHaveLength(1);
    expect(got[0]![1]).toMatch(/Allowance A \(ended 28 Feb 2026\), Allowance A \(ended 28 Feb 2026\) are not on this line/);
  });

  it('names the rows it speaks of, by id, for the approval gate', () => {
    const got = leftOutWarnings([row('A', 500), row('A', 500, { assignmentId: 'second' }), row('B', 70)], new Map([['A', 800], ['B', 70]]));
    expect(got.map((r) => [r.code, r.assignments])).toEqual([[PAID, ['row B']], [PART, ['row A', 'second']]]);
  });

  it('two weekly runs together: the total they paid is compared, each run counted once whatever rows it covered', () => {
    const rows = [row('A', 0, { runs: weeks(200, 200) }), row('A', 0, { assignmentId: 'second', runs: weeks(200, 200).slice(1) })];
    const [[code, message], ...more] = said(rows, [['A', 400]]) as [readonly [string, string]];
    expect([code, more]).toEqual([PAID, []]);
    expect(message).toContain('are not on this line: the weekly runs already paid them to the last day.');
    const [[part, both]] = said(rows, [['A', 500]]) as [readonly [string, string]];
    expect(part).toBe(PART);
    expect(both).toMatch(/the weekly runs for 15–28 Feb 2026 covered those days\. Together they paid R ?400[.,]00 .* come to R ?500[.,]00 for those runs\./);
    expect(both).toMatch(/R ?100[.,]00 difference is owed.*dated 1 Mar 2026 or later/);
  });

  it('paid more than the rows now show: nothing to add', () => {
    const [[code, message]] = said([row('A', 500)], [['A', 400]]) as [readonly [string, string]];
    expect(code).toBe(PART);
    expect(message).toContain('nothing is added here');
    expect(message).not.toContain('once-off');
  });

  it.each(['3801', '3802', '3804'])('a %s: no once-off is named, since it would be refused', (code) => {
    const [[, message]] = said([row('A', 300, { code })], [['A', 500]]) as [readonly [string, string]];
    expect(message).toMatch(/can't be given on weekly or fortnightly pay yet, so the R ?200[.,]00 difference can't be added/);
    expect(message).not.toContain('once-off');
  });

  it('a 3810, assignable at these frequencies, keeps the once-off', () => {
    expect(said([row('A', 300, { code: '3810' })], [['A', 500]])[0]![1]).toContain('once-off');
  });
});

describe('amountDue', () => {
  const c = (id: string, amount: number, over: Partial<EmployeeComponent> = {}) => ({ component: { id }, amount, ...over }) as EmployeeComponent;
  it('the sum of the component\'s rows; null when one is costed on the line', () => {
    expect(amountDue([c('A', 500), c('A', 300), c('B', 9)], 'A')).toBe(800);
    expect(amountDue([c('B', 9)], 'A')).toBe(0);
    expect(amountDue([c('A', 0, { percentOfRfi: 0.075 })], 'A')).toBeNull();
    expect(amountDue([c('A', 90, { dbMemberCategoryFactor: 0.12 })], 'A')).toBeNull();
  });
});

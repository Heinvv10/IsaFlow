/** A FibreFlow week over two months, monthly-paid staff: which days are held for payroll to enter (#1662, B4). */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: vi.fn() }));

import { mapWorker } from '@/modules/accounting/services/payroll/externalHours/externalHoursMapping';
import { isOpenDay } from '@/modules/accounting/services/payroll/externalHours/externalHoursHeldDays';
import { monthEndHold, type MonthEndArgs } from '@/modules/accounting/services/payroll/externalHours/externalHoursMonthEnd';
import type { RunSlot } from '@/modules/accounting/services/payroll/externalHours/externalHoursRuns';
import type { ExternalHoursLine } from '@/modules/accounting/services/payroll/externalHours/externalHoursTypes';

const run = (month: string, last: number, status = 'draft'): RunSlot =>
  ({ runId: month, status, payFrequency: 'monthly', periodStart: `${month}-01`, periodEnd: `${month}-${last}` });
const held = (args: Partial<MonthEndArgs>, date: string) => monthEndHold({
  lockId: 'week', periodStart: '2026-12-28', periodEnd: '2027-01-03', runs: [], prior: [], before: new Set(), ...args,
}, 'e1')(date);

describe.each([
  ['December to January', '2026-12-28', '2027-01-03', '2026-12', 31, '2027-01', 31, '2026-12-30', '2027-01-02', 'January 2027', 'December 2026'],
  ['February to March', '2027-02-22', '2027-03-07', '2027-02', 28, '2027-03', 31, '2027-02-26', '2027-03-02', 'March 2027', 'February 2027'],
])('%s', (_name, periodStart, periodEnd, first, firstDays, second, secondDays, before, after, secondName, firstName) => {
  const week = { periodStart, periodEnd };

  it('applies the open month and holds the month with no run yet', () => {
    const runs = [run(first, firstDays)];
    expect(held({ ...week, runs }, before)).toBeNull();
    expect(held({ ...week, runs }, after)).toContain(`No monthly pay run for ${secondName} is open yet`);
  });

  it('holds the approved month and applies the open one', () => {
    const runs = [run(first, firstDays, 'approved'), run(second, secondDays)];
    expect(held({ ...week, runs }, before)).toBe(`The monthly pay run for ${firstName} is approved: add this day to the next run. A later push will not write it.`);
    expect(held({ ...week, runs }, after)).toBeNull();
  });

  it('holds nothing with both months open, or with neither (the whole push is refused as before)', () => {
    for (const runs of [[run(first, firstDays), run(second, secondDays)], [], [run(first, firstDays, 'approved')]]) {
      expect([held({ ...week, runs }, before), held({ ...week, runs }, after)]).toEqual([null, null]);
    }
  });

  it('keeps a day held in every later version, also once its run is open', () => {
    const runs = [run(first, firstDays), run(second, secondDays)];
    expect(held({ ...week, runs, before: new Set([`e1|${after}`]) }, after)).toMatch(/later push never writes it/);
  });

  it('does not hold a month this lock already wrote for them', () => {
    const runs = [run(first, firstDays, 'approved'), run(second, secondDays)];
    const prior = [{
      lockId: 'week', employeeId: 'e1', payFrequency: 'monthly', periodStart: `${first}-01`, periodEnd: `${first}-${firstDays}`,
      runId: first, kind: 'overtime_1_5' as const, quantity: 200, days: {},
    }];
    expect(held({ ...week, runs, prior }, before)).toBeNull();
  });
});

describe('a held day', () => {
  const state = (added: number | null, dismissed: number[] = []) =>
    ({ added, dismissed: new Map(dismissed.map((h) => [h, { reason: 'r', runId: 'run' }])) });

  it('is open until added, or dismissed at the hours FibreFlow sends', () => {
    expect(isOpenDay(undefined, 200)).toBe(true);
    expect(isOpenDay(state(200), 200)).toBe(false);
    expect(isOpenDay(state(null, [200]), 200)).toBe(false);
  });

  it('comes back when FibreFlow sends other hours, added ones for correction only', () => {
    expect(isOpenDay(state(200), 300)).toBe(true);
    expect(isOpenDay(state(null, [200]), 300)).toBe(true);
  });
});

describe('the mapping', () => {
  const terms = { payBasis: 'monthly' as const, ordinarilyWorksSundays: false, startDate: '2020-01-01', hoursPerDay: 8, endDate: null };
  const line = (workDate: string, hourType: ExternalHoursLine['hourType']): ExternalHoursLine => ({
    workerRef: 'w', workerName: 'W', payrollCode: 'P', idNumber: null, idKind: null, workDate, hourType, hours: 2,
  } as ExternalHoursLine);

  it('lists a held day with its hours, and only one that would have been written', () => {
    const mapped = mapWorker([line('2026-12-30', 'overtime'), line('2027-01-02', 'overtime'), line('2027-01-02', 'ordinary')], terms,
      () => 'dec', (d) => (d > '2026-12-31' ? 'later' : null));
    expect(mapped.heldLines).toEqual([{ workDate: '2027-01-02', hourType: 'overtime', hours: 2, reason: 'later', monthEnd: true, kind: 'overtime_1_5' }]);
    expect(mapped.contributions.get('dec')).toMatchObject({ overtime_1_5: 200 });
  });
});

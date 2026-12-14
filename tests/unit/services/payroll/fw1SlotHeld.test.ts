/**
 * FW1 round 3 (#1973 ruling): a vehicle pay-day slot another run already carries for the employee is nil, so a tax year
 * never passes 12 x monthly whatever the pay-week history. Ported from the breaker's round-3 repro: every Sunday of tax
 * year 2027 is paid (slots 1-52), then the late week of 22-28 Feb 2027 is created after a 1 March move to Saturday and
 * paid Sat 27 Feb, slot 52 again. The DB read and the real calculate path are proven on PG16 in
 * w7-fw1-fringe-frequency.int.test.ts; here the decision (slotHolder, lineFringeCadence, vehiclePeriodBenefit).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: vi.fn(), withTransaction: vi.fn() }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
import { resolveRunPeriod, DEFAULT_PAY_WEEK } from '@/modules/accounting/services/payroll/payrollPayWeek';
import { payDaySlot, vehiclePeriodBenefit } from '@/modules/accounting/services/payroll/fringeBenefits';
import { lineFringeCadence } from '@/modules/accounting/services/payroll/payrollRunComponents';
import { slotHolder, type VehicleLineElsewhere } from '@/modules/accounting/services/payroll/vehicleSlotHeld';
import type { PayrollEmployee, PayrollPeriod } from '@/modules/accounting/services/payroll/payrollTypes';

const weekly = { id: 'e1', payFrequency: 'weekly' } as unknown as PayrollEmployee;
const line = (runId: string, start: string, end: string, runDate: string | null, frequency = 'weekly'): VehicleLineElsewhere =>
  ({ employeeId: 'e1', runId, frequency, periodStart: start, periodEnd: end, runDate });

describe('slotHolder: the run already carrying this pay date\'s slot', () => {
  const sun = line('run-sun', '2027-02-15', '2027-02-21', '2027-02-21');

  it('Sat 27 Feb 2027 is slot 52, which the Sunday 21 Feb run holds: named by its dates and pay date', () => {
    expect([payDaySlot('weekly', '2027-02-27'), payDaySlot('weekly', '2027-02-21')]).toEqual([52, 52]);
    expect(slotHolder([sun], 'weekly', '2027-02-27')).toEqual({ runId: 'run-sun', label: 'the weekly run for 15–21 Feb 2027, paid Sun 21 Feb 2027' });
  });

  it('a different slot, another tax year, another frequency or no lines hold nothing', () => {
    expect(slotHolder([sun], 'weekly', '2027-02-28')).toBeUndefined(); // slot 53
    expect(slotHolder([line('old', '2026-02-16', '2026-02-22', '2026-02-22')], 'weekly', '2027-02-27')).toBeUndefined();
    expect(slotHolder([{ ...sun, frequency: 'fortnightly' }], 'weekly', '2027-02-27')).toBeUndefined();
    expect(slotHolder([], 'weekly', '2027-02-27')).toBeUndefined();
  });

  it('the holder\'s pay date is payDateOf: run_date, else period_end', () => {
    expect(slotHolder([line('r', '2027-02-15', '2027-02-21', null)], 'weekly', '2027-02-27')?.runId).toBe('r');
    expect(slotHolder([line('r', '2027-02-08', '2027-02-14', '2027-02-21')], 'weekly', '2027-02-27')?.runId).toBe('r');
    expect(slotHolder([line('r', '2027-02-15', '2027-02-21', '2027-03-01')], 'weekly', '2027-02-27')).toBeUndefined();
  });

  it('the line is nil, keeping its slot and naming the holder', () => {
    const at = lineFringeCadence(weekly, { month: 2, year: 2027, start: '2027-02-22', end: '2027-02-28' } as PayrollPeriod, '2027-02-27', [sun]);
    expect(at).toEqual({ frequency: 'weekly', payDate: '2027-02-27', slotHeldBy: slotHolder([sun], 'weekly', '2027-02-27') });
    expect(vehiclePeriodBenefit(400000, false, at)).toEqual({
      amount: 0, periodValue: { monthly: 14000, periodsInYear: 52, slot: 52, heldBy: slotHolder([sun], 'weekly', '2027-02-27') },
    });
  });
});

describe('the breaker\'s round-3 year: the late last-year week after a 1 March pay-day move', () => {
  it('52 Sundays then Sat 27 Feb 2027: the late week is nil and the year is exactly 12 x 14 000 = 168 000', () => {
    const sunday = { ...DEFAULT_PAY_WEEK, payWeekStartDow: 1, payWeekday: 7 };
    const periods: Array<{ start: string; end: string; payDate: string }> = [];
    for (let s = Date.parse('2026-02-23T00:00:00Z'); s <= Date.parse('2027-02-15T00:00:00Z'); s += 7 * 86_400_000) {
      const p = resolveRunPeriod('weekly', new Date(s).toISOString().slice(0, 10), sunday);
      if (p.payDate >= '2026-03-01') periods.push({ start: p.periodStart, end: p.periodEnd, payDate: p.payDate });
    }
    const late = resolveRunPeriod('weekly', '2027-02-22', { ...sunday, payWeekday: 6 });
    periods.push({ start: late.periodStart, end: late.periodEnd, payDate: late.payDate });
    const carried: VehicleLineElsewhere[] = [];
    const amounts = periods.map((p, i) => {
      const at = lineFringeCadence(weekly, { month: 0, year: 0, start: p.start, end: p.end } as PayrollPeriod, p.payDate, carried);
      const { amount } = vehiclePeriodBenefit(400000, false, at);
      if (amount > 0) carried.push(line(`run-${i}`, p.start, p.end, p.payDate));
      return amount;
    });
    expect([periods.length, late.payDate, amounts.at(-1)]).toEqual([53, '2027-02-27', 0]);
    expect(Math.round(amounts.reduce((a, b) => a + b, 0) * 100) / 100).toBe(168000);
  });

  it('accepted limit kept: a move to a LATER weekday can skip a slot, so the year is short of 12 x monthly, never over', () => {
    // Saturdays to 29 Aug 2026 (slot 26), then Sundays from 6 Sep 2026 (slot 28): slot 27 is never paid; 28 Feb 2027 is slot 53, nil.
    const pays: string[] = [];
    for (let d = Date.parse('2026-03-07T00:00:00Z'); d <= Date.parse('2026-08-29T00:00:00Z'); d += 7 * 86_400_000) pays.push(new Date(d).toISOString().slice(0, 10));
    for (let d = Date.parse('2026-09-06T00:00:00Z'); d <= Date.parse('2027-02-28T00:00:00Z'); d += 7 * 86_400_000) pays.push(new Date(d).toISOString().slice(0, 10));
    const slots = pays.map((p) => payDaySlot('weekly', p));
    const year = pays.reduce((n, p) => n + vehiclePeriodBenefit(400000, false, { frequency: 'weekly', payDate: p }).amount, 0);
    const slot27 = vehiclePeriodBenefit(400000, false, { frequency: 'weekly', payDate: '2026-09-05' }).amount;
    expect([slots.includes(27), slots.at(-1), Math.round(year * 100) / 100]).toEqual([false, 53, Math.round((168000 - slot27) * 100) / 100]);
  });
});

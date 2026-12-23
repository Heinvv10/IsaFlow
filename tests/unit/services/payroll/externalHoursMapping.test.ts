/**
 * #1662 plan ruling 5, every BCEA multiplier: ordinary -> hours (hourly staff), overtime 1.5x, public holiday 2x, Sunday 2x
 * or 1.5x for an employee who ordinarily works Sundays; leave/sick and unpaid hours on a monthly salary are held line by
 * line; a holiday not worked and a day-paid worker's days need an ordinary working day (and, for days, a full one).
 */
import { describe, expect, it } from 'vitest';
import { mapWorker, type MappingTerms } from '@/modules/accounting/services/payroll/externalHours/externalHoursMapping';
import type { ExternalHoursLine, HourType } from '@/modules/accounting/services/payroll/externalHours/externalHoursTypes';

const l = (hourType: HourType, hours: number, workDate = '2026-12-14', more: Partial<ExternalHoursLine> = {}): ExternalHoursLine => ({
  workerRef: 's1', workerName: 'T M', payrollCode: 'VF1', idNumber: null, workDate, hourType, hours,
  ordinaryDay: 'yes', dayFraction: 1, ...more,
});
const hourly: MappingTerms = { payBasis: 'hourly', ordinarilyWorksSundays: false, endDate: null };
const daily: MappingTerms = { payBasis: 'daily', ordinarilyWorksSundays: false, endDate: null };
const one = () => 'P';
const slot = (lines: ExternalHoursLine[], terms = hourly) => mapWorker(lines, terms, one).contributions.get('P');

describe('mapWorker — BCEA multipliers', () => {
  it('ordinary hours are the run hours of an hourly employee', () => {
    expect(slot([l('ordinary', 8), l('ordinary', 7.5, '2026-12-15')])).toEqual({ ordinary: 1550, day: 0, overtime_1_5: 0, overtime_2: 0 });
  });

  it('overtime is 1.5x', () => {
    expect(slot([l('overtime', 2.25)])).toEqual({ ordinary: 0, day: 0, overtime_1_5: 225, overtime_2: 0 });
  });

  it('public holiday worked is 2x', () => {
    expect(slot([l('public_holiday', 8)])).toEqual({ ordinary: 0, day: 0, overtime_1_5: 0, overtime_2: 800 });
  });

  it('Sunday is 2x for an employee who does not ordinarily work Sundays', () => {
    expect(slot([l('sunday', 6)])).toEqual({ ordinary: 0, day: 0, overtime_1_5: 0, overtime_2: 600 });
  });

  it('Sunday is 1.5x for an employee flagged "ordinarily works Sundays"', () => {
    expect(slot([l('sunday', 6)], { payBasis: 'hourly', ordinarilyWorksSundays: true, endDate: null })).toEqual({ ordinary: 0, day: 0, overtime_1_5: 600, overtime_2: 0 });
  });

  it('a monthly employee gets overtime, Sunday and holiday pay but no hours (the salary pays them)', () => {
    const m = slot([l('ordinary', 40), l('overtime', 3), l('sunday', 4), l('public_holiday', 8)], { payBasis: 'monthly', ordinarilyWorksSundays: false, endDate: null });
    expect(m).toEqual({ ordinary: 0, day: 0, overtime_1_5: 300, overtime_2: 1200 });
  });

  it('unpaid hours are not paid and not subtracted again for hourly staff (FibreFlow already left that day without ordinary hours)', () => {
    const r = mapWorker([l('ordinary', 8), l('unpaid', 8, '2026-12-15')], hourly, one);
    expect(r.contributions.get('P')).toEqual({ ordinary: 800, day: 0, overtime_1_5: 0, overtime_2: 0 });
    expect(r.totals.unpaid).toBe(800);
    expect(r.heldLines).toEqual([]);
  });

  it('routes each day to its own pay period', () => {
    const r = mapWorker([l('ordinary', 8, '2026-12-31'), l('ordinary', 6, '2027-01-01')], hourly, (d) => d.slice(0, 7));
    expect([...r.contributions.entries()]).toEqual([
      ['2026-12', { ordinary: 800, day: 0, overtime_1_5: 0, overtime_2: 0 }],
      ['2027-01', { ordinary: 600, day: 0, overtime_1_5: 0, overtime_2: 0 }],
    ]);
  });
});

describe('mapWorker — held lines: the rest of the worker goes through', () => {
  const monthly: MappingTerms = { payBasis: 'monthly', ordinarilyWorksSundays: false, endDate: null };

  it('leave and sick hours are held line by line; the worked hours are sent', () => {
    const r = mapWorker([l('ordinary', 8), l('leave', 8, '2026-12-15'), l('sick', 4, '2026-12-16')], hourly, one);
    expect(r.contributions.get('P')).toEqual({ ordinary: 800, day: 0, overtime_1_5: 0, overtime_2: 0 });
    expect(r.heldLines).toEqual([
      { workDate: '2026-12-15', hourType: 'leave', hours: 8, reason: expect.stringMatching(/^Leave .*IsaFlow leave/) },
      { workDate: '2026-12-16', hourType: 'sick', hours: 4, reason: expect.stringMatching(/^Sick leave .*IsaFlow leave/) },
    ]);
    expect([r.totals.leave, r.totals.sick]).toEqual([800, 400]);
  });

  it('a monthly salary: only the unpaid line is held, the overtime is sent', () => {
    const r = mapWorker([l('overtime', 2), l('unpaid', 8, '2026-12-15')], monthly, one);
    expect(r.contributions.get('P')).toEqual({ ordinary: 0, day: 0, overtime_1_5: 200, overtime_2: 0 });
    expect(r.heldLines).toEqual([{ workDate: '2026-12-15', hourType: 'unpaid', hours: 8, reason: expect.stringMatching(/monthly salary/) }]);
  });

  it('lines after the last working day are held and need no pay period; the last day itself is sent', () => {
    const r = mapWorker([l('ordinary', 8), l('ordinary', 8, '2026-12-15'), l('leave', 8, '2026-12-16')],
      { ...hourly, endDate: '2026-12-14' }, (date) => { expect(date).toBe('2026-12-14'); return 'P'; });
    expect(r.contributions.get('P')).toEqual({ ordinary: 800, day: 0, overtime_1_5: 0, overtime_2: 0 });
    expect(r.heldLines.map((x) => [x.workDate, x.reason])).toEqual(['2026-12-15', '2026-12-16']
      .map((d) => [d, expect.stringMatching(/last working day in IsaFlow \(2026-12-14\)/)]));
  });

  it('a week that is only leave sends nothing and needs no pay period', () => {
    const r = mapWorker([l('leave', 8)], hourly, () => { throw new Error('a held line is routed to no run'); });
    expect(r.contributions.size).toBe(0);
    expect(r.heldLines).toHaveLength(1);
  });

  it('a holiday not worked on an ordinary weekday is 1x for hourly staff, one day for day-paid, nothing for monthly', () => {
    const off = [l('public_holiday_off', 8)];
    expect(slot(off)).toEqual({ ordinary: 800, day: 0, overtime_1_5: 0, overtime_2: 0 });
    expect(slot(off, daily)).toEqual({ ordinary: 0, day: 100, overtime_1_5: 0, overtime_2: 0 });
    const salaried = mapWorker(off, monthly, one);
    expect([salaried.contributions.size, salaried.heldLines.length]).toEqual([0, 0]);
  });

  it.each([['saturday', /Saturday/], ['part_time', /Part-time/], ['unknown', /did not say/]] as const)(
    'a holiday not worked is held when the day is %s', (ordinaryDay, reason) => {
      for (const terms of [hourly, daily]) {
        const r = mapWorker([l('public_holiday_off', 8, '2026-12-19', { ordinaryDay })], terms, one);
        expect(r.heldLines).toEqual([expect.objectContaining({ hourType: 'public_holiday_off', reason: expect.stringMatching(reason) })]);
        expect(r.contributions.size).toBe(0);
      }
    });

  it('a day-paid worker gets one day for a full approved ordinary day; part of a day is held, never pro rata', () => {
    const r = mapWorker([l('ordinary', 8), l('ordinary', 4, '2026-12-15'), l('ordinary', 4, '2026-12-17', { dayFraction: 0.5 }),
      l('ordinary', 8, '2026-12-18', { dayFraction: null }), l('overtime', 2)], daily, one);
    expect(r.contributions.get('P')).toEqual({ ordinary: 0, day: 200, overtime_1_5: 200, overtime_2: 0 });
    expect(r.heldLines.map((x) => [x.workDate, x.reason])).toEqual([
      ['2026-12-17', expect.stringMatching(/Part of a day/)], ['2026-12-18', expect.stringMatching(/full day/)]]);
  });

  it('hours actually worked by hourly staff need no ordinary-day answer', () => {
    expect(slot([l('ordinary', 5, '2026-12-19', { ordinaryDay: 'saturday', dayFraction: null })]))
      .toEqual({ ordinary: 500, day: 0, overtime_1_5: 0, overtime_2: 0 });
  });
});

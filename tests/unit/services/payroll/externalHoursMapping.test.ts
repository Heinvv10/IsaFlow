/**
 * #1662 plan ruling 5, every BCEA multiplier: ordinary -> hours (hourly staff), overtime 1.5x, public holiday 2x, Sunday 2x
 * or 1.5x for an employee who ordinarily works Sundays; leave/sick and unpaid hours on a monthly salary are held line by
 * line; a holiday not worked and a day-paid worker's days need an ordinary working day (and, for days, a full one).
 */
import { describe, expect, it } from 'vitest';
import { overtimeAmountCents, overtimeHourlyRate } from '@/modules/accounting/services/payroll/payrollRunInputUnits';
import { mapWorker, type MappingTerms } from '@/modules/accounting/services/payroll/externalHours/externalHoursMapping';
import type { ExternalHoursLine, HourType } from '@/modules/accounting/services/payroll/externalHours/externalHoursTypes';

const l = (hourType: HourType, hours: number, workDate = '2026-12-14', more: Partial<ExternalHoursLine> = {}): ExternalHoursLine => ({
  workerRef: 's1', workerName: 'T M', payrollCode: 'VF1', idNumber: null, workDate, hourType, hours,
  ordinaryDay: 'yes', dayFraction: 1, dayHours: 8, assumedSchedule: false, assumedFullTime: false, ...more,
});
const hourly: MappingTerms = { payBasis: 'hourly', ordinarilyWorksSundays: false, startDate: null, endDate: null, hoursPerDay: null };
const daily: MappingTerms = { ...hourly, payBasis: 'daily', hoursPerDay: 8 };
const salaried: MappingTerms = { ...hourly, payBasis: 'monthly' };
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
    expect(slot([l('sunday', 6)], { ...hourly, ordinarilyWorksSundays: true })).toEqual({ ordinary: 0, day: 0, overtime_1_5: 600, overtime_2: 0 });
  });

  it('a monthly employee gets overtime and Sunday pay but no hours (the salary pays them)', () => {
    const m = slot([l('ordinary', 8), l('overtime', 3, '2026-12-15'), l('sunday', 4, '2026-12-20')], salaried);
    expect(m).toEqual({ ordinary: 0, day: 0, overtime_1_5: 300, overtime_2: 400 });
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
    const r = mapWorker([l('overtime', 2), l('unpaid', 8, '2026-12-15')], salaried, one);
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
    const month = mapWorker(off, salaried, one);
    expect([month.contributions.size, month.heldLines.length]).toEqual([0, 0]);
  });

  it.each([['saturday', /Saturday/], ['part_time', /Part-time/], ['short_hours', /under the full company week/],
    ['contract_unknown', /no contract type/], ['not_employed', /not record them as employed/], ['unknown', /did not say/]] as const)(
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

describe('mapWorker — BCEA s18, a worked public holiday: 2x only where 2x reaches the minimum', () => {
  const worked = (hours: number, more: Partial<ExternalHoursLine> = {}, terms: MappingTerms = hourly) =>
    mapWorker([l('public_holiday', hours, '2026-12-16', more)], terms, one);
  const held = (hours: number, more: Partial<ExternalHoursLine> = {}, terms: MappingTerms = hourly) => {
    const r = worked(hours, more, terms);
    expect(r.contributions.size).toBe(0);
    expect(r.heldLines).toHaveLength(1);
    return r.heldLines[0]!.reason;
  };

  it('s18(2)(b)(i): on an ordinary day a full day or longer is sent at 2x', () => {
    for (const hours of [8, 10]) expect(worked(hours).contributions.get('P')!.overtime_2).toBe(hours * 100);
  });

  it('s18(2)(b)(i): on an ordinary day a short shift is held, naming double the day as the minimum', () => {
    expect(held(4)).toMatch(/s18\(2\)\(b\) needs at least 16\.00 hours' pay \(double an ordinary day of 8\.00 hours\).*gives 8\.00.*by hand/);
    expect(held(7.99)).toMatch(/at least 16\.00 hours/);
  });

  it('s18(3): a Saturday holiday worked for 5 hours is held, naming the day plus the hours as the minimum', () => {
    expect(held(5, { ordinaryDay: 'saturday' })).toMatch(/s18\(3\) needs at least 13\.00 hours' pay \(an ordinary day of 8\.00 hours plus the 5\.00 worked\).*gives 10\.00/);
    expect(held(5, { ordinaryDay: 'sunday' })).toMatch(/s18\(3\) needs at least 13\.00/);
    expect(worked(8, { ordinaryDay: 'saturday' }).contributions.get('P')!.overtime_2).toBe(800);
  });

  it('s18: a day-paid worker is measured against their own longer day, so 2x of the day rate is never short', () => {
    expect(held(8, {}, { ...daily, hoursPerDay: 9 })).toMatch(/at least 18\.00 hours' pay/);
    expect(worked(8, {}, daily).contributions.get('P')!.overtime_2).toBe(800);
  });

  it.each([['part_time', /Part-time/], ['short_hours', /under the full/], ['contract_unknown', /no contract type/], ['unknown', /did not say/]] as const)(
    's18: with the ordinary day unsettled (%s) the worked holiday is held for payroll to work out', (ordinaryDay, why) => {
      expect(held(8, { ordinaryDay })).toMatch(why);
      expect(held(8, { ordinaryDay })).toMatch(/cannot tell the BCEA s18 minimum.*by hand/);
    });

  it('s18: an unsent day length holds the line', () => {
    expect(held(8, { dayHours: null })).toMatch(/length of an ordinary day.*by hand/);
  });

  it('s18(2)(b): a monthly salary already holds the ordinary day, so 2x on top is never written', () => {
    expect(held(8, {}, salaried)).toMatch(/monthly salary.*at least 8\.00 hours' pay on top/);
    expect(held(10, {}, salaried)).toMatch(/at least 10\.00 hours' pay on top/);
    expect(held(5, { ordinaryDay: 'saturday' }, salaried)).toMatch(/at least 13\.00 hours' pay on top/);
  });

  it('s18(2)(b) worked example from the run\'s own rate code: 2x on top of a salary would pay the holiday three times', () => {
    const employee = { payBasis: 'monthly' as const, hourlyRate: null, dailyRate: null, hoursPerDay: 8, hoursPerWeek: 40 };
    const rate = overtimeHourlyRate(employee, 20_000)!;
    const dayInSalary = Math.round(rate * 8 * 100);
    const onTop = overtimeAmountCents(8, rate, 2);
    expect([rate, dayInSalary, onTop]).toEqual([115.38, 92_304, 184_608]);
    expect((dayInSalary + onTop) / dayInSalary).toBe(3);
  });
});

describe('mapWorker — one day pay a date, employment and the company-schedule count', () => {
  it('a date with hours worked and a holiday not worked pays one of them: the holiday line is held', () => {
    for (const terms of [hourly, daily]) {
      const r = mapWorker([l('ordinary', 8), l('public_holiday_off', 8)], terms, one);
      expect(r.contributions.get('P')).toEqual(terms === daily
        ? { ordinary: 0, day: 100, overtime_1_5: 0, overtime_2: 0 } : { ordinary: 800, day: 0, overtime_1_5: 0, overtime_2: 0 });
      expect(r.heldLines).toEqual([expect.objectContaining({ hourType: 'public_holiday_off', reason: expect.stringMatching(/also locked for this date/) })]);
    }
    const both = mapWorker([l('public_holiday', 8), l('public_holiday_off', 8)], hourly, one);
    expect([both.contributions.get('P')!.ordinary, both.heldLines.map((x) => x.hourType)]).toEqual([0, ['public_holiday_off']]);
  });

  it('a holiday not worked before the IsaFlow start date is held; the start date itself is paid', () => {
    const terms = { ...hourly, startDate: '2026-12-15' };
    const r = mapWorker([l('public_holiday_off', 8), l('public_holiday_off', 8, '2026-12-15')], terms, one);
    expect(r.contributions.get('P')!.ordinary).toBe(800);
    expect(r.heldLines).toEqual([expect.objectContaining({ workDate: '2026-12-14', reason: expect.stringMatching(/before their start date/) })]);
  });

  it('counts the sent lines whose pay rests on the company schedule for shift or flexible staff', () => {
    const lines = [l('ordinary', 8), l('public_holiday_off', 8, '2026-12-16'), l('overtime', 2, '2026-12-17'),
      l('ordinary', 4, '2026-12-18', { dayFraction: 0.5 })].map((x) => ({ ...x, assumedSchedule: true }));
    expect(mapWorker(lines, daily, one).onCompanySchedule).toBe(2);
    expect(mapWorker(lines, hourly, one).onCompanySchedule).toBe(1);
    expect(mapWorker(lines, salaried, one).onCompanySchedule).toBe(0);
  });

  it('counts the same way the sent lines that rest on full-time assumed for want of weekly hours', () => {
    const lines = [l('ordinary', 8), l('public_holiday_off', 8, '2026-12-16'), l('overtime', 2, '2026-12-17'),
      l('ordinary', 4, '2026-12-18', { dayFraction: 0.5 })].map((x) => ({ ...x, assumedFullTime: true }));
    expect(mapWorker(lines, daily, one).onAssumedFullTime).toBe(2);
    expect(mapWorker(lines, hourly, one).onAssumedFullTime).toBe(1);
    expect(mapWorker(lines, salaried, one).onAssumedFullTime).toBe(0);
  });

  it.each(['hours_unknown', 'contract_unknown', 'short_hours'] as const)('holds a day-paid day answered %s', (ordinaryDay) => {
    const lines = [l('ordinary', 8, '2026-12-14', { ordinaryDay })];
    expect(mapWorker(lines, daily, one).heldLines).toHaveLength(1);
  });
});

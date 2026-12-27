/**
 * #1662: the FibreFlow hours push is judged strictly before anything is read or written. Unknown hour types (night)
 * refuse the whole push with a named reason; a line's ordinary-day fields default to unsaid; the sha256 ignores line order.
 */
import { describe, expect, it } from 'vitest';
import { parseExternalHoursPush } from '@/modules/accounting/services/payroll/externalHours/externalHoursParse';
import { ExternalHoursRefused } from '@/modules/accounting/services/payroll/externalHours/externalHoursTypes';

const CO = '11111111-1111-4111-8111-111111111111';
const line = (over: Record<string, unknown> = {}) => ({
  worker_ref: 'staff-1', worker_name: 'Thabo Mokoena', payroll_code: 'VF001', id_number: '8001015009087', id_kind: 'id',
  work_date: '2026-12-14', hour_type: 'ordinary', hours: 8, ...over,
});
const body = (over: Record<string, unknown> = {}) => ({
  company_id: CO, ff_week_lock_id: 'attendance-week:2026-12-14', version: 1,
  period_start: '2026-12-14', period_end: '2026-12-20', lines: [line()], ...over,
});
const refusal = (b: unknown): ExternalHoursRefused => {
  try {
    parseExternalHoursPush(b);
  } catch (err) {
    if (err instanceof ExternalHoursRefused) return err;
    throw err;
  }
  throw new Error('expected a refusal');
};

describe('parseExternalHoursPush', () => {
  it('parses a valid push, hours as numbers to the hundredth', () => {
    const p = parseExternalHoursPush(body({ lines: [line(), line({ hour_type: 'overtime', hours: 1.25 })] }));
    expect(p).toMatchObject({ companyId: CO, lockId: 'attendance-week:2026-12-14', version: 1, periodStart: '2026-12-14', periodEnd: '2026-12-20' });
    expect(p.lines.map((l) => [l.hourType, l.hours])).toEqual([['ordinary', 8], ['overtime', 1.25]]);
    expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('the sha256 is the same whatever order the lines come in, and differs when an hour changes', () => {
    const a = parseExternalHoursPush(body({ lines: [line(), line({ hour_type: 'overtime', hours: 2 })] })).sha256;
    const b = parseExternalHoursPush(body({ lines: [line({ hour_type: 'overtime', hours: 2 }), line()] })).sha256;
    const c = parseExternalHoursPush(body({ lines: [line(), line({ hour_type: 'overtime', hours: 2.5 })] })).sha256;
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });

  it('night hours refuse the whole push, named', () => {
    const r = refusal(body({ lines: [line(), line({ hour_type: 'night', hours: 3 })] }));
    expect(r.code).toBe('UNKNOWN_HOUR_TYPE');
    expect(r.status).toBe(400);
    expect(r.message).toContain('"night"');
    expect(r.message).toContain('Night hours have no pay ruling');
    expect(r.message).toContain('Thabo Mokoena');
  });

  it('takes a public holiday not worked, with the ordinary-day fields; unsaid ones are unknown', () => {
    const p = parseExternalHoursPush(body({ lines: [
      line({ hour_type: 'public_holiday_off', ordinary_day: 'yes', day_fraction: 1 }),
      line({ work_date: '2026-12-15' }), line({ work_date: '2026-12-16', ordinary_day: null, day_fraction: null }),
    ] }));
    expect(p.lines.map((l) => [l.hourType, l.ordinaryDay, l.dayFraction])).toEqual([
      ['public_holiday_off', 'yes', 1], ['ordinary', 'unknown', null], ['ordinary', 'unknown', null]]);
  });

  it.each([{ ordinary_day: 'maybe' }, { ordinary_day: 1 }, { day_fraction: 1.5 }, { day_fraction: -1 }, { day_fraction: '1' }])(
    'refuses %o', (over) => {
      expect(refusal(body({ lines: [line(over)] })).code).toBe('INVALID_PAYLOAD');
    });

  it('takes the day length and the company-schedule mark; left out, they are unsaid and false', () => {
    const p = parseExternalHoursPush(body({ lines: [
      line({ hour_type: 'public_holiday', ordinary_day: 'short_hours', day_hours: 8, assumed_schedule: true, assumed_full_time: true }),
      line({ work_date: '2026-12-15', day_hours: null }),
    ] }));
    expect(p.lines.map((l) => [l.ordinaryDay, l.dayHours, l.assumedSchedule, l.assumedFullTime])).toEqual([['short_hours', 8, true, true], ['unknown', null, false, false]]);
  });

  it.each([{ day_hours: 0 }, { day_hours: 25 }, { day_hours: '8' }, { assumed_schedule: 1 }, { assumed_schedule: null }, { assumed_full_time: 'yes' }])('refuses %o', (over) => {
    expect(refusal(body({ lines: [line(over)] })).code).toBe('INVALID_PAYLOAD');
  });

  it('the sha256 changes when an ordinary-day answer changes', () => {
    const sha = (day: string) => parseExternalHoursPush(body({ lines: [line({ ordinary_day: day })] })).sha256;
    expect(sha('yes')).not.toBe(sha('saturday'));
  });

  it('any other type refuses the whole push', () => {
    const other = refusal(body({ lines: [line({ hour_type: 'standby' })] }));
    expect(other.code).toBe('UNKNOWN_HOUR_TYPE');
    expect(other.message).toContain('no pay ruling');
  });

  it('refuses an unknown or missing key, a bad company id, version or lock id', () => {
    expect(refusal(body({ extra: 1 })).message).toContain('Unknown push field: extra');
    const { lines: _l, ...noLines } = body();
    expect(refusal(noLines).message).toContain('Missing push field: lines');
    expect(refusal(body({ company_id: 'nope' })).code).toBe('INVALID_PAYLOAD');
    expect(refusal(body({ version: 0 })).code).toBe('INVALID_PAYLOAD');
    expect(refusal(body({ version: 1.5 })).code).toBe('INVALID_PAYLOAD');
    expect(refusal(body({ ff_week_lock_id: 'a b' })).code).toBe('INVALID_PAYLOAD');
    expect(refusal(body({ lines: [line({ colour: 'red' })] })).message).toContain('Unknown Line 1 field: colour');
  });

  it('refuses a day outside the period, a reversed or over-long period, and a non-date', () => {
    expect(refusal(body({ lines: [line({ work_date: '2026-12-21' })] })).message).toContain('outside');
    expect(refusal(body({ period_end: '2026-12-13' })).code).toBe('INVALID_PAYLOAD');
    expect(refusal(body({ period_end: '2027-01-14' })).code).toBe('INVALID_PAYLOAD');
    expect(refusal(body({ period_start: '2026-02-30' })).message).toContain('not a calendar date');
  });

  it('refuses hours of 0, above 24, with three decimals, as text, or more than 24 on one day', () => {
    for (const hours of [0, -1, 24.01, 1.005, '8', Number.NaN]) expect(refusal(body({ lines: [line({ hours })] })).code).toBe('INVALID_PAYLOAD');
    expect(refusal(body({ lines: [line({ hours: 16 }), line({ hour_type: 'overtime', hours: 8.5 })] })).message).toContain('more than 24 hours');
  });

  it('refuses a duplicate line and a worker whose identity differs between lines', () => {
    expect(refusal(body({ lines: [line(), line()] })).message).toContain('appear twice');
    expect(refusal(body({ lines: [line(), line({ work_date: '2026-12-15', payroll_code: 'VF002' })] })).message).toContain('different name, payroll code or ID number');
  });

  it('refuses an ID number that is not 13 digits; null and empty are "not given"', () => {
    expect(refusal(body({ lines: [line({ id_number: '123' })] })).code).toBe('INVALID_PAYLOAD');
    expect(refusal(body({ lines: [line({ id_number: 8001015009087 })] })).code).toBe('INVALID_PAYLOAD');
    expect(parseExternalHoursPush(body({ lines: [line({ id_number: null, payroll_code: '' })] })).lines[0]).toMatchObject({ idNumber: null, payrollCode: null });
  });

  it('takes the kind FibreFlow says, refuses a number without one, and drops separators and case', () => {
    const one = (over: Record<string, unknown>) => parseExternalHoursPush(body({ lines: [line(over)] })).lines[0];
    expect(one({ id_number: '800101-5009 087' })).toMatchObject({ idNumber: '8001015009087', idKind: 'id' });
    expect(one({ id_number: 'a 12.345/678', id_kind: 'passport' })).toMatchObject({ idNumber: 'A12345678', idKind: 'passport' });
    expect(one({ id_number: null })).toMatchObject({ idNumber: null, idKind: null });
    for (const id_kind of [null, undefined]) expect(refusal(body({ lines: [line({ id_kind })] })).message).toContain('id_kind must say');
    expect(refusal(body({ lines: [line({ id_kind: 'other' })] })).message).toContain('id_kind must be');
    expect(refusal(body({ lines: [line({ id_number: '---' })] })).code).toBe('INVALID_PAYLOAD');
  });

  it('refuses control characters in a name', () => {
    expect(refusal(body({ lines: [line({ worker_name: 'A\u0000B' })] })).code).toBe('INVALID_PAYLOAD');
  });

  it('accepts an empty week (a re-lock that leaves nobody): nothing to send, prior hours are taken back', () => {
    expect(parseExternalHoursPush(body({ lines: [] })).lines).toEqual([]);
  });
});

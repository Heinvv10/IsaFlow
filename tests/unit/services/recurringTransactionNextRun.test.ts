/**
 * #2031: the calendar arithmetic of a recurring transaction template. A day the target month lacks clamps to its last
 * day; an anchor day brings the schedule back afterwards. Chains of successive runs are in recurringTransactionRun.test.ts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { advanceDate, anchorDayFor } from '@/modules/accounting/services/gl/recurringSchedule';
import { calculateNextRunDate } from '@/modules/accounting/services/core/recurringTransactionService';
import { assertRunDay, runDayChoices, runDayFor } from '@/modules/accounting/services/core/recurringTemplateSchedule';

const step = (from: string, frequency: string) =>
  calculateNextRunDate(new Date(`${from}T00:00:00Z`), frequency).toISOString().slice(0, 10);

describe('anchorDayFor: the stored anchor counts only while the next run date agrees with it', () => {
  it.each([
    ['the day itself', '2026-03-31', 31, 31],
    ['the month end it was clamped to', '2026-02-28', 31, 31],
    ['the month end of a 30-day month', '2026-04-30', 31, 31],
    ['a leap February', '2028-02-29', 30, 30],
    ['no anchor stored', '2026-02-28', null, 28],
    ['a date the anchor does not explain', '2026-04-15', 31, 15],
    ['28 February in a leap year, which is not its end', '2028-02-28', 31, 28],
  ])('%s', (_case, date, stored, anchor) => {
    expect(anchorDayFor(date, stored)).toBe(anchor);
  });
});

describe('advanceDate', () => {
  it('runs on the anchor day, clamped to the target month', () => {
    expect(advanceDate('2026-02-28', 'monthly', 31)).toBe('2026-03-31');
    expect(advanceDate('2026-02-28', 'monthly', 29)).toBe('2026-03-29');
    expect(advanceDate('2026-03-30', 'monthly', 30)).toBe('2026-04-30');
    expect(advanceDate('2027-02-28', 'quarterly', 30)).toBe('2027-05-30');
  });

  it('without an anchor keeps its month-end rule, which recurring invoices and journals still use', () => {
    expect(advanceDate('2026-02-28', 'monthly')).toBe('2026-03-31');
  });
});

describe('one interval', () => {
  it.each([
    ['2026-01-28', 'monthly', '2026-02-28'],
    ['2026-02-28', 'monthly', '2026-03-28'],
    ['2026-01-31', 'monthly', '2026-02-28'],
    ['2028-01-31', 'monthly', '2028-02-29'],
    ['2026-11-30', 'quarterly', '2027-02-28'],
    ['2028-02-29', 'annually', '2029-02-28'],
    ['2026-04-30', 'monthly', '2026-05-30'],
  ])('%s %s', (from, frequency, next) => {
    expect(step(from, frequency)).toBe(next);
  });
});

describe('the server time zone', () => {
  const original = process.env.TZ;
  afterEach(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });

  it.each(['UTC', 'Africa/Johannesburg', 'America/New_York', 'Pacific/Auckland'])('does not move the date in %s', (zone) => {
    process.env.TZ = zone;
    expect(step('2026-01-31', 'monthly')).toBe('2026-02-28');
  });
});

describe('the run day a user can see and choose', () => {
  it.each([
    ['28 February', '2027-02-28', [28, 29, 30, 31]],
    ['29 February in a leap year', '2028-02-29', [29, 30, 31]],
    ['28 February in a leap year, not its end', '2028-02-28', [28]],
    ['the end of a 30-day month', '2027-04-30', [30, 31]],
    ['the 31st', '2027-03-31', [31]],
    ['mid month', '2027-03-15', [15]],
  ])('%s offers %s', (_label, date, days) => {
    expect(runDayChoices(date)).toEqual(days);
  });

  it('reads the stored day for month-based templates only', () => {
    expect(runDayFor('2027-02-28', 'monthly', 31)).toBe(31);
    expect(runDayFor('2027-02-28', 'quarterly', null)).toBe(28);
    expect(runDayFor('2027-02-28', 'annually', 29)).toBe(29);
    for (const frequency of ['daily', 'weekly']) expect(runDayFor('2027-02-28', frequency, 31)).toBeNull();
    expect(runDayFor(null, 'monthly', 31)).toBeNull();
  });

  it('refuses a day the next run date cannot be, with a sentence that says what fits', () => {
    expect(() => assertRunDay('2027-02-28', 'monthly', 31)).not.toThrow();
    for (const [date, day, sentence] of [
      ['2027-02-28', 27, 'Day 27 does not fit a next run date of 2027-02-28: choose 28 to 31, or change the date.'],
      ['2027-03-15', 31, 'Day 31 does not fit a next run date of 2027-03-15: choose 15, or change the date.'],
      [null, 1, 'Set a next run date before choosing a day of the month.'],
      [undefined, 1, 'Set a next run date before choosing a day of the month.'],
    ] as const) {
      expect(() => assertRunDay(date, 'monthly', day)).toThrow(sentence);
    }
    for (const frequency of ['daily', 'weekly']) {
      expect(() => assertRunDay('2027-02-28', frequency, 28)).toThrow(`A ${frequency} template has no day of the month.`);
    }
  });
});

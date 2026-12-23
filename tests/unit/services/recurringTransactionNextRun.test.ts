/**
 * #2031: the next run date of a recurring transaction template across short months. `setMonth(+1)` on 31 January lands
 * on 3 March and skips February. Calendar dates only: each result is fed back in, as successive runs do.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { calculateNextRunDate } from '@/modules/accounting/services/core/recurringTransactionService';

/** The next `runs` run dates after `from` (YYYY-MM-DD). */
function schedule(from: string, frequency: string, runs: number): string[] {
  const dates: string[] = [];
  let current = new Date(`${from}T00:00:00Z`);
  for (let i = 0; i < runs; i++) {
    current = calculateNextRunDate(current, frequency);
    dates.push(current.toISOString().slice(0, 10));
  }
  return dates;
}

describe('monthly from the 31st', () => {
  it('clamps to the end of February and comes back to the 31st', () => {
    expect(schedule('2026-01-31', 'monthly', 4)).toEqual(['2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31']);
  });

  it('uses 29 February in a leap year', () => {
    expect(schedule('2028-01-31', 'monthly', 3)).toEqual(['2028-02-29', '2028-03-31', '2028-04-30']);
  });
});

describe('monthly from 29 and 30 January never skips February', () => {
  // The table holds no anchor day, so February's month end stays a month end afterwards (advanceDate; #1108).
  it.each([
    ['2026-01-29', ['2026-02-28', '2026-03-31', '2026-04-30']],
    ['2026-01-30', ['2026-02-28', '2026-03-31', '2026-04-30']],
    ['2028-01-29', ['2028-02-29', '2028-03-31', '2028-04-30']],
    ['2028-01-30', ['2028-02-29', '2028-03-31', '2028-04-30']],
  ])('%s', (from, next) => {
    expect(schedule(from, 'monthly', 3)).toEqual(next);
  });

  it('a 28th of January also becomes a month end after a 28-day February', () => {
    expect(schedule('2026-01-28', 'monthly', 2)).toEqual(['2026-02-28', '2026-03-31']);
  });
});

describe('quarterly', () => {
  it('from 30 November lands on the end of February', () => {
    expect(schedule('2026-11-30', 'quarterly', 1)).toEqual(['2027-02-28']);
    expect(schedule('2027-11-30', 'quarterly', 1)).toEqual(['2028-02-29']);
  });

  it('from 31 August keeps the month end', () => {
    expect(schedule('2026-08-31', 'quarterly', 3)).toEqual(['2026-11-30', '2027-02-28', '2027-05-31']);
  });
});

describe('annually', () => {
  it('from 29 February runs on 28 February until the next leap year', () => {
    expect(schedule('2028-02-29', 'annually', 4)).toEqual(['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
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
    expect(schedule('2026-01-31', 'monthly', 2)).toEqual(['2026-02-28', '2026-03-31']);
  });
});

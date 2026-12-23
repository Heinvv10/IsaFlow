/** Which weekly or fortnightly period pays a once-off: the one rule the reader's window and the writers' guard share. */
import { describe, expect, it } from 'vitest';
import { onceOffPayingPeriod, windowReachesRun, type OnceOffTerms } from '@/modules/accounting/services/payroll/payrollOnceOffOwner';

const payWeek = { payWeekStartDow: 1, payWeekday: 5, fortnightAnchor: '2026-03-02' };
const open: OnceOffTerms = { paidThrough: null, startDate: null, endDate: null };
const march = { from: '2026-03-03', to: '2026-03-31' };
const startOf = (w: { from: string; to: string | null }, terms: Partial<OnceOffTerms>, frequency: 'weekly' | 'fortnightly' = 'weekly') =>
  onceOffPayingPeriod(w, frequency, payWeek, { ...open, ...terms })?.periodStart ?? null;

describe('windowReachesRun', () => {
  it('covers the run\'s last day, or starts in the run\'s days', () => {
    expect([
      windowReachesRun(march, '2026-03-09', '2026-03-15'),
      windowReachesRun({ from: '2026-03-03', to: '2026-03-04' }, '2026-03-02', '2026-03-08'),
      windowReachesRun(march, '2026-03-30', '2026-04-05'),
      windowReachesRun(march, '2026-02-23', '2026-03-01'),
      windowReachesRun({ from: '2026-03-03', to: '2026-03-02' }, '2026-03-02', '2026-03-08'),
    ]).toEqual([true, true, false, false, false]);
  });
});

describe('onceOffPayingPeriod', () => {
  it('is the first period after every paid run that reads it', () => {
    expect([startOf(march, {}), startOf(march, { paidThrough: '2026-03-08' }), startOf(march, { paidThrough: '2026-03-22' })])
      .toEqual(['2026-03-02', '2026-03-09', '2026-03-23']);
    expect([startOf(march, {}, 'fortnightly'), startOf(march, { paidThrough: '2026-03-15' }, 'fortnightly')])
      .toEqual(['2026-03-02', '2026-03-16']);
  });

  it('is none once every period that reads it is paid', () => {
    expect(startOf(march, { paidThrough: '2026-03-29' })).toBeNull();
    expect(startOf(march, { paidThrough: '2026-03-29' }, 'fortnightly')).toBeNull();
  });

  it('keeps to the employee\'s employment', () => {
    expect(startOf(march, { startDate: '2026-03-20' })).toBe('2026-03-16');
    expect(startOf(march, { startDate: '2026-04-15' })).toBeNull();
    expect(startOf({ from: '2026-03-30', to: '2026-03-31' }, { endDate: '2026-03-03' })).toBeNull();
    expect(startOf({ from: '2026-03-04', to: '2026-03-31' }, { endDate: '2026-03-03' })).toBe('2026-03-02');
  });

  it('finds the period of an open-ended window, and none without a first fortnight date', () => {
    expect(startOf({ from: '2026-03-03', to: null }, { paidThrough: '2026-04-05' })).toBe('2026-04-06');
    expect(onceOffPayingPeriod(march, 'fortnightly', { ...payWeek, fortnightAnchor: null }, open)).toBeNull();
  });
});

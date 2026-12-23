/**
 * #1662: the proposal on a held public holiday line of a salaried employee is the holiday entry's own figure (BCEA s18(2)(b),
 * s18(3)), and there is none where the day, the date or the employment does not settle it.
 */
import { describe, expect, it } from 'vitest';
import { holidayProposal } from '@/modules/accounting/services/payroll/externalHours/externalHoursProposal';
import type { HeldLine } from '@/modules/accounting/services/payroll/externalHours/externalHoursTypes';

const terms = { dayHours: 8, hourlyRate: 115.38, startDate: '2020-01-01', endDate: null };
const dates = ['2026-12-16', '2026-12-25', '2026-12-26'];
const held = (more: Partial<HeldLine> = {}): HeldLine => ({ workDate: '2026-12-16', hourType: 'public_holiday', hours: 8, reason: 'Held.', ordinaryDay: 'yes', ...more });

describe('holidayProposal', () => {
  it('an ordinary day adds one day; a Saturday adds a day and the hours worked', () => {
    expect(holidayProposal(held(), terms, dates)).toEqual({ amount: 923.04, basis: expect.stringMatching(/8\.00 h added/) });
    expect(holidayProposal(held({ workDate: '2026-12-26', hours: 6, ordinaryDay: 'saturday' }), terms, dates)!.amount).toBe(1615.32);
  });

  it.each([
    ['another hour type', { hourType: 'sunday' as const }],
    ['a date that is not a holiday of the run', { workDate: '2026-12-17' }],
    ['a day FibreFlow did not settle', { ordinaryDay: 'unknown' as const }],
    ['no day answer kept', { ordinaryDay: undefined }],
  ])('proposes nothing for %s', (_name, more) => {
    expect(holidayProposal(held(more), terms, dates)).toBeUndefined();
  });

  it('proposes nothing outside their employment', () => {
    expect(holidayProposal(held(), { ...terms, startDate: '2026-12-17' }, dates)).toBeUndefined();
    expect(holidayProposal(held(), { ...terms, endDate: '2026-12-15' }, dates)).toBeUndefined();
  });
});

/**
 * The line results of public holiday work and overtime priced on an earning not called "Basic Salary"
 * (holidayResults, overtimeResults): each employee gets their own, and one warning an earning however many rows used it.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: vi.fn(), withTransaction: vi.fn() }));

import { holidayResults, type HolidayRowCheck } from '@/modules/accounting/services/payroll/payrollRunHolidayGate';
import { overtimeResults, type OvertimeRowCheck } from '@/modules/accounting/services/payroll/payrollRunOvertimeGate';

const holiday = (employeeId: string, date: string, standIn: string | null, message: string | null = null): HolidayRowCheck =>
  ({ employeeId, employeeNumber: employeeId, date, cents: 1, message, standIn });
const overtime = (employeeId: string, standIn?: string): OvertimeRowCheck =>
  ({ employeeId, employeeNumber: employeeId, message: null, standIn });
const said = (results: Array<{ code: string; severity: string; message: string }>) => results.map((r) => `${r.severity} ${r.code}: ${r.message}`);

describe('public holiday work', () => {
  const checks = [holiday('e1', '2026-12-16', 'Monthly pay'), holiday('e1', '2026-12-25', 'Monthly pay'), holiday('e2', '2026-12-16', 'Wage', 'does not fit')];

  it('warns once an earning, naming every day priced on it, and only that employee\'s', () => {
    expect(said(holidayResults(checks, 'e1'))).toEqual([
      expect.stringMatching(/^warning HOLIDAY_SALARY_EARNING: .*16 Dec 2026, 25 Dec 2026 is priced on "Monthly pay"/),
    ]);
  });

  it('keeps the warning beside a blocking error', () => {
    expect(said(holidayResults(checks, 'e2'))).toEqual([
      'error HOLIDAY_TERMS_CHANGED: does not fit',
      expect.stringMatching(/^warning HOLIDAY_SALARY_EARNING: .*"Wage"/),
    ]);
  });
});

describe('overtime', () => {
  const checks = [overtime('e1', 'Monthly pay'), overtime('e1', 'Monthly pay'), overtime('e2', 'Wage'), overtime('e3')];

  it('warns once an earning however many rows used it, and only that employee\'s', () => {
    expect(said(overtimeResults(checks, 'e1'))).toEqual([expect.stringMatching(/^warning OVERTIME_SALARY_EARNING: .*"Monthly pay"/)]);
    expect(overtimeResults(checks, 'e3')).toEqual([]);
  });
});

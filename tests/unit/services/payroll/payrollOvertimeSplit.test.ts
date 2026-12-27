/**
 * Overtime of a salaried employee is priced on the basic of the days worked (migration 1086): one rate while the basic is the
 * same on every day they were employed, the hours of each part where it starts, ends or changes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sqlMock, componentsMock } = vi.hoisted(() => ({ sqlMock: vi.fn(), componentsMock: vi.fn() }));
vi.mock('@/lib/neon', () => ({ sql: sqlMock, withTransaction: vi.fn() }));
vi.mock('@/modules/accounting/services/payroll/payrollComponentService', () => ({ getEmployeeComponents: componentsMock }));

import { priceOvertime } from '@/modules/accounting/services/payroll/payrollRunOvertimePrice';
import { overtimeBasisOf, splitFits } from '@/modules/accounting/services/payroll/payrollOvertimeBasis';
import type { PayrollEmployee } from '@/modules/accounting/services/payroll/payrollTypes';

interface Row { id: string; name: string; from: string; to: string | null; amount: number; code?: string }

/** The employee's recurring 3601 rows, served to both reads: the period's rows, and the rows in force on one day. */
function salary(rows: Row[]) {
  sqlMock.mockImplementation(async () => rows.map((r) => ({
    id: r.id, name: r.name, sarsSourceCode: r.code ?? '3601', componentType: 'earning', effectiveFrom: r.from, effectiveTo: r.to,
  })));
  componentsMock.mockImplementation(async (_e: string, _c: string, day: string) => rows
    .filter((r) => r.from <= day && (r.to === null || r.to >= day))
    .map((r) => ({ amount: r.amount, isRecurring: true, component: { id: r.id, name: r.name } })));
}
const person = (over: Partial<PayrollEmployee> = {}) => ({
  id: 'e1', firstName: 'Thandi', lastName: 'Mokoena', employeeNumber: 'E1', payBasis: 'monthly', payFrequency: 'monthly',
  hoursPerWeek: 45, startDate: '2020-01-01', endDate: null, ...over,
}) as unknown as PayrollEmployee;
const december = { year: 2026, month: 12 };
const basic = (from: string, to: string | null, amount = 20000): Row => ({ id: 'basic', name: 'Basic Salary', from, to, amount });
const allowance: Row = { id: 'allow', name: 'Shift Allowance', from: '2020-01-01', to: null, amount: 1950 };
const price = (quantity: number, split?: Parameters<typeof priceOvertime>[3]['split']) =>
  priceOvertime('c1', person(), december, { quantity, multiplier: 1.5, split });

beforeEach(() => { sqlMock.mockReset(); componentsMock.mockReset(); });

describe('overtime priced on the basic of the days worked', () => {
  it('a month with one unchanged basic takes a total, to the cent, with no split', async () => {
    salary([basic('2020-01-01', null), allowance]);
    // 20 000 / (45 x 52 / 12) = 102.5641 -> R102.56; 10 h x 1.5 = R1 538.40
    await expect(price(10)).resolves.toEqual({ cents: 153840, split: null });
  });

  it('a basic that ends mid-month beside a longer allowance asks for the hours of each part, and never prices on the allowance', async () => {
    salary([basic('2020-01-01', '2026-12-15'), allowance]);
    await expect(price(10)).rejects.toThrow(/starts, ends or changes in this pay period.*01.*15/);
    const basis = await overtimeBasisOf('c1', person(), december);
    expect(basis).toEqual({ split: true, name: 'Basic Salary', stretches: [
      { from: '2026-12-01', to: '2026-12-15', basic: 20000, hourlyRate: 102.56 },
      { from: '2026-12-16', to: '2026-12-31', basic: null, hourlyRate: null },
    ] });
    await expect(price(10, [{ from: '2026-12-01', to: '2026-12-15', basic: 20000, hours: 10 }]))
      .resolves.toMatchObject({ cents: 153840 });
  });

  it('a basic that starts mid-month prices the days it was in force', async () => {
    salary([basic('2026-12-16', null), allowance]);
    await expect(price(4, [{ from: '2026-12-16', to: '2026-12-31', basic: 20000, hours: 4 }])).resolves.toMatchObject({ cents: 61536 });
  });

  it('a raise with overtime on both sides prices each side at its own rate', async () => {
    salary([basic('2020-01-01', '2026-12-14'), basic('2026-12-15', null, 25000)]);
    const split = [
      { from: '2026-12-01', to: '2026-12-14', basic: 20000, hours: 6 },
      { from: '2026-12-15', to: '2026-12-31', basic: 25000, hours: 4 },
    ];
    // 6 x 102.56 x 1.5 = 923.04; 4 x 128.21 x 1.5 = 769.26
    await expect(price(10, split)).resolves.toEqual({ cents: 92304 + 76926, split });
  });

  it('refuses a split once the salary has changed, and a total that is not the sum of its parts', async () => {
    salary([basic('2020-01-01', '2026-12-14'), basic('2026-12-15', null, 26000)]);
    const old = [
      { from: '2026-12-01', to: '2026-12-14', basic: 20000, hours: 6 },
      { from: '2026-12-15', to: '2026-12-31', basic: 25000, hours: 4 },
    ];
    await expect(price(10, old)).rejects.toThrow(/salary changed/i);
    await expect(price(9, old.map((s) => (s.basic === 25000 ? { ...s, basic: 26000 } : s)))).rejects.toThrow(/together they are the total/);
    expect(splitFits(await overtimeBasisOf('c1', person(), december), old)).toBe(false);
  });

  it('refuses a split sent for a month that has one basic', async () => {
    salary([basic('2020-01-01', null)]);
    await expect(price(1, [{ from: '2026-12-01', to: '2026-12-31', basic: 20000, hours: 1 }])).rejects.toThrow(/salary changed/i);
  });

  it('days they were not employed cut nothing: a joiner whose basic starts with them is not asked', async () => {
    salary([basic('2026-12-10', null)]);
    await expect(overtimeBasisOf('c1', person({ startDate: '2026-12-10' }), december)).resolves.toEqual({ split: false, rate: 102.56, problem: null, blocks: false });
  });

  it('a joiner whose basic starts later than the employment does is asked for a split', async () => {
    salary([basic('2026-12-10', null)]);
    const joiner = person({ startDate: '2026-12-05' });
    await expect(overtimeBasisOf('c1', joiner, december)).resolves.toMatchObject({ split: true, stretches: [
      { from: '2026-12-05', to: '2026-12-09', basic: null }, { from: '2026-12-10', to: '2026-12-31', basic: 20000 },
    ] });
    await expect(priceOvertime('c1', joiner, december, { quantity: 1, multiplier: 1.5 })).rejects.toThrow(/starts, ends or changes/);
  });

  it.each(['Salary', 'Monthly pay'])('the only salary earning, named "%s", is priced as before', async (name) => {
    salary([{ id: 'only', name, from: '2020-01-01', to: null, amount: 20000 }]);
    await expect(price(10)).resolves.toEqual({ cents: 153840, split: null });
  });

  it('two rows of one amount back to back are one basic', async () => {
    salary([basic('2020-01-01', '2026-12-14'), basic('2026-12-15', null)]);
    await expect(overtimeBasisOf('c1', person(), december)).resolves.toEqual({ split: false, rate: 102.56, problem: null, blocks: false });
  });

  it('no basic on any day worked is refused with the reason, not priced on the allowance', async () => {
    salary([basic('2026-12-20', null), allowance]);
    await expect(priceOvertime('c1', person({ endDate: '2026-12-15' }), december, { quantity: 1, multiplier: 1.5 }))
      .rejects.toThrow(/Overtime for Thandi Mokoena cannot be priced: Basic Salary is not in force on/);
  });

  it('staff paid by the hour are priced on their own rate, without reading a salary', async () => {
    await expect(overtimeBasisOf('c1', person({ payBasis: 'hourly', hourlyRate: 80 }), december)).resolves.toEqual({ split: false, rate: 80, problem: null, blocks: false });
    expect(sqlMock).not.toHaveBeenCalled();
  });

  it('dated hours fill the parts themselves; a date with no basic is refused, never moved to another part', async () => {
    salary([basic('2020-01-01', '2026-12-14'), basic('2026-12-15', null, 25000)]);
    const dated = (dates: Record<string, number>) => priceOvertime('c1', person(), december, { quantity: 10, multiplier: 1.5, dates });
    await expect(dated({ '2026-12-02': 250, '2026-12-14': 350, '2026-12-15': 400 })).resolves.toEqual({ cents: 92304 + 76926, split: [
      { from: '2026-12-01', to: '2026-12-14', basic: 20000, hours: 6 },
      { from: '2026-12-15', to: '2026-12-31', basic: 25000, hours: 4 },
    ] });
    salary([basic('2020-01-01', '2026-12-15'), allowance]);
    await expect(dated({ '2026-12-02': 600, '2026-12-20': 400 }))
      .rejects.toThrow(/Overtime for Thandi Mokoena on 20 .*cannot be priced: Basic Salary is not in force on 20 /);
  });

  it('dates change nothing in a month with one basic', async () => {
    salary([basic('2020-01-01', null)]);
    await expect(priceOvertime('c1', person(), december, { quantity: 10, multiplier: 1.5, dates: { '2026-12-02': 1000 } }))
      .resolves.toEqual({ cents: 153840, split: null });
  });
});

/** A held day paid on a later run (#1662) is priced on the salary in force on that day, as a part of its own. */
describe('a day of an earlier month paid on this run', () => {
  const january = { year: 2027, month: 1 };
  const pay = (quantity: number, dates: Record<string, number>) => priceOvertime('c1', person(), january, { quantity, multiplier: 1.5, dates });
  const dec30 = { from: '2026-12-30', to: '2026-12-30', basic: 20000 };

  it('a raise on 1 January: the December day at December\'s salary, January\'s hours at the new one, in one row', async () => {
    salary([basic('2020-01-01', '2026-12-31'), basic('2027-01-01', null, 25000)]);
    // 2 x 102.56 x 1.5 = 307.68; 4 x 128.21 x 1.5 = 769.26
    await expect(pay(6, { '2026-12-30': 200, '2027-01-02': 400 })).resolves.toEqual({ cents: 30768 + 76926, split: [
      { ...dec30, hours: 2 }, { from: '2027-01-01', to: '2027-01-31', basic: 25000, hours: 4 },
    ] });
  });

  it('is a part of its own even where the salary did not change', async () => {
    salary([basic('2020-01-01', null)]);
    await expect(overtimeBasisOf('c1', person(), january, ['2026-12-30', '2027-01-02'])).resolves.toEqual({
      split: true, name: 'Basic Salary', stretches: [
        { ...dec30, hourlyRate: 102.56, earlier: true }, { from: '2027-01-01', to: '2027-01-31', basic: 20000, hourlyRate: 102.56 },
      ],
    });
  });

  it('a raise mid-January: three parts, each at its own salary', async () => {
    salary([basic('2020-01-01', '2027-01-14'), basic('2027-01-15', null, 25000)]);
    await expect(pay(8, { '2026-12-30': 200, '2027-01-02': 200, '2027-01-20': 400 })).resolves.toEqual({ cents: 30768 + 30768 + 76926, split: [
      { ...dec30, hours: 2 }, { from: '2027-01-01', to: '2027-01-14', basic: 20000, hours: 2 },
      { from: '2027-01-15', to: '2027-01-31', basic: 25000, hours: 4 },
    ] });
  });

  it('a basic that ended on 31 December still prices the December day; a January day is refused', async () => {
    salary([basic('2020-01-01', '2026-12-31')]);
    sqlMock.mockImplementationOnce(async () => []); // January's read finds no 3601 earning
    await expect(pay(2, { '2026-12-30': 200 })).resolves.toEqual({ cents: 30768, split: [{ ...dec30, hours: 2 }] });
    await expect(pay(4, { '2026-12-30': 200, '2027-01-02': 200 }))
      .rejects.toThrow(/Overtime for Thandi Mokoena on 02 .*cannot be priced: Basic Salary is not in force on 02 /);
  });

  it('names the earning an earlier day was priced on where it is not "Basic Salary"', async () => {
    const wage: Row = { id: 'wage', name: 'Wage', from: '2020-01-01', to: '2026-12-31', amount: 20000 };
    salary([wage, basic('2027-01-01', null)]);
    const read = (r: Row) => async () => [{ id: r.id, name: r.name, sarsSourceCode: '3601', componentType: 'earning', effectiveFrom: r.from, effectiveTo: r.to }];
    // The reads in order: January's rows, December's rows, then what December's stand-in check finds.
    sqlMock.mockImplementationOnce(read(basic('2027-01-01', null))).mockImplementationOnce(read(wage)).mockImplementationOnce(read(wage));
    const basis = await overtimeBasisOf('c1', person(), january, ['2026-12-30']);
    expect(basis).toMatchObject({ split: true, standIn: 'Wage', stretches: [{ basic: 20000, earlier: true }, { basic: 20000 }] });
  });

  it('no basic on the day itself is refused with the usual text', async () => {
    salary([basic('2027-01-01', null)]);
    await expect(pay(2, { '2026-12-30': 200 })).rejects.toThrow(/on 30 .*cannot be priced: Basic Salary is not in force on 30 /);
  });

  it('a stored split with the earlier part fits only while that day\'s salary is unchanged', async () => {
    salary([basic('2020-01-01', null)]);
    const split = [{ ...dec30, hours: 2 }, { from: '2027-01-01', to: '2027-01-31', basic: 20000, hours: 0 }];
    expect(splitFits(await overtimeBasisOf('c1', person(), january, split.map((s) => s.from)), split)).toBe(true);
    salary([basic('2020-01-01', '2026-12-31', 21000), basic('2027-01-01', null)]);
    expect(splitFits(await overtimeBasisOf('c1', person(), january, split.map((s) => s.from)), split)).toBe(false);
  });
});


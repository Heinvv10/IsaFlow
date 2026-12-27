/**
 * The approval check on stored overtime (payrollRunOvertimeGate): every overtime row the run pays is judged, wherever its
 * dates sit, and it blocks only where the stored figure cannot be trusted.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  employee: {} as Record<string, unknown>,
  salary: [] as Array<{ id: string; name: string; from: string; to: string | null; amount: number; code?: string }>,
  rows: [] as Array<Record<string, unknown>>,
  paid: [] as string[],
  flagged: false,
}));

vi.mock('@/lib/neon', () => ({
  withTransaction: vi.fn(),
  sql: vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('FROM payroll_run_headers')) return [{ period_year: 2026, period_month: 12, pay_frequency: 'monthly', run_kind: 'regular' }];
    if (text.includes('FROM payroll_run_lines')) return [{ employee_id: 'e1', employee_number: 'E1', flagged: db.flagged }];
    if (text.includes('pc.sars_source_code')) {
      return db.salary.map((r) => ({ id: r.id, name: r.name, sarsSourceCode: r.code ?? '3601', componentType: 'earning', effectiveFrom: r.from, effectiveTo: r.to }));
    }
    return db.rows;
  }),
}));
vi.mock('@/modules/accounting/services/payroll/payrollEmployeeService', () => ({ getPayrollEmployee: vi.fn(async () => db.employee) }));
vi.mock('@/modules/accounting/services/payroll/payrollRecurringShareRead', () => ({
  readRunComponents: vi.fn(async () => db.paid.map((id) => ({ assignmentId: id, rateMultiplier: 1.5 }))),
}));
vi.mock('@/modules/accounting/services/payroll/payrollComponentService', () => ({
  getEmployeeComponents: vi.fn(async (_e: string, _c: string, day: string) => db.salary
    .filter((r) => r.from <= day && (r.to === null || r.to >= day))
    .map((r) => ({ amount: r.amount, isRecurring: true, component: { id: r.id, name: r.name } }))),
}));

import { overtimeRefusal } from '@/modules/accounting/services/payroll/payrollRunOvertimeGate';

const salary = (name: string, amount = 20000, from = '2020-01-01', to: string | null = null, id = name) => ({ id, name, amount, from, to });
/** An overtime row on the run's own key; `moved` gives it other dates. */
const row = (over: Record<string, unknown> = {}) => ({
  id: 'ot1', employee_id: 'e1', quantity: 10, rate_multiplier: 1.5, overtime_split: null,
  effective_from: '2026-12-01', effective_to: '2026-12-31', is_recurring: false, on_key: true, ...over,
});
const moved = (over: Record<string, unknown> = {}) => row({ effective_from: '2026-12-02', on_key: false, ...over });
const refusal = () => overtimeRefusal('c1', 'r1').then((r) => r?.detail ?? null);
const ended = [salary('Basic Salary', 20000, '2020-01-01', '2026-12-15'), salary('Shift Allowance', 1950)];

beforeEach(() => {
  db.employee = {
    id: 'e1', firstName: 'Thandi', lastName: 'Mokoena', employeeNumber: 'E1', payBasis: 'monthly', payFrequency: 'monthly',
    hoursPerWeek: 45, startDate: '2020-01-01', endDate: null,
  };
  db.salary = [salary('Basic Salary')];
  db.rows = [row()];
  db.paid = ['ot1'];
  db.flagged = false;
});

describe('overtime rows off the run\'s own dates', () => {
  it('a row whose start was moved by a day still refuses in a month whose basic changes', async () => {
    db.salary = ended;
    db.rows = [moved()];
    expect(await refusal()).toMatch(/dates are not the pay period's.*clear it.*enter the hours on the pay run/);
  });

  it('a moved row that carries a split refuses in any month', async () => {
    db.rows = [moved({ overtime_split: [{ from: '2026-12-01', to: '2026-12-31', basic: 20000, hours: 10 }] })];
    expect(await refusal()).toMatch(/dates are not the pay period's/);
  });

  it('a moved total in a month with one basic is paid as entered', async () => {
    db.rows = [moved()];
    expect(await refusal()).toBeNull();
  });

  it('a row the run does not pay is not judged', async () => {
    db.salary = ended;
    db.paid = [];
    expect(await refusal()).toBeNull();
  });
});

describe('a line calculated with the error', () => {
  it('is refused until it is calculated again, also once the row itself is in order', async () => {
    db.flagged = true;
    expect(await refusal()).toMatch(/^E1: the pay line was calculated while their overtime could not be paid: recalculate this run\.$/);
  });
});

describe('blocks only where there is no basic to price on', () => {
  it.each(['Salary', 'Monthly pay'])('the only salary earning, named "%s", is paid as before', async (name) => {
    db.salary = [salary(name)];
    expect(await refusal()).toBeNull();
  });

  it('staff paid by the hour from the employee record are paid as before, with no salary earning at all', async () => {
    db.employee = { ...db.employee, payBasis: 'hourly', hourlyRate: 80 };
    db.salary = [];
    expect(await refusal()).toBeNull();
  });

  it('two salary earnings, neither named, running the whole month: nothing changed, so the total is paid as before', async () => {
    db.salary = [salary('Salary'), salary('Allowance', 1950)];
    expect(await refusal()).toBeNull();
  });

  const unnamed = () => [salary('Salary', 20000, '2020-01-01', '2026-12-15'), salary('Allowance', 1950)];
  const name = (from: string) => db.salary.map((r) => (r.id === from ? { ...r, name: 'Basic Salary' } : r));

  it('two salary earnings, neither named, one of them ending inside the month: refused, naming the way out', async () => {
    db.salary = unnamed();
    expect(await refusal()).toMatch(/more than one 3601 earning.*Put the salary under an earning called "Basic Salary".*split the hours/);
  });

  it('that way out works: the salary under "Basic Salary" asks for its parts, and the split clears the block', async () => {
    db.salary = unnamed();
    db.salary = name('Salary');
    expect(await refusal()).toMatch(/is one total, but the basic salary starts, ends or changes/);
    db.rows = [row({ overtime_split: [{ from: '2026-12-01', to: '2026-12-15', basic: 20000, hours: 10 }] })];
    expect(await refusal()).toBeNull();
  });

  it('that way out works: where the salary ran the whole month, "Basic Salary" is all it takes', async () => {
    db.salary = [salary('Salary'), salary('Allowance', 1950, '2020-01-01', '2026-12-15')];
    expect(await refusal()).toMatch(/Put the salary under an earning called "Basic Salary"/);
    db.salary = name('Salary');
    expect(await refusal()).toBeNull();
  });

  it.each([
    ['nothing at all', []],
    ['only an earning of another code', [{ ...salary('Commission'), code: '3606' }]],
  ])('a salaried employee with %s as salary is refused', async (_case, rows) => {
    db.salary = rows;
    expect(await refusal()).toMatch(/has no Basic Salary \(3601\) in this pay period/);
  });
});

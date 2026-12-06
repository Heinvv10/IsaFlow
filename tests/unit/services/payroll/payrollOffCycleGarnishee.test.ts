/**
 * Off-cycle pay takes no garnishee (issue #1674 ruling, Hein 29 Nov 2026, option A; review #1679e): only the regular
 * run deducts the month's instalment. The off-cycle line carries an info notice instead.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({ sql: vi.fn() }));

import { offCycleGarnisheeNotice } from '@/modules/accounting/services/payroll/payrollGarnisheeRun';
import { lineGarnisheeOrders, type GarnisheeOrderInput } from '@/modules/accounting/services/payroll/payrollGarnishee';
import { calculatePayrollLine } from '@/modules/accounting/services/payroll/payrollCalculator';
import type { EmployeeComponent, PayrollEmployee } from '@/modules/accounting/services/payroll/payrollTypes';

const order = (o: Partial<GarnisheeOrderInput>): GarnisheeOrderInput => ({
  id: 'o-1', kind: 'emolument_attachment', reference: 'CASE-1', creditorName: 'Creditor', instalment: 2000,
  balance: null, priority: 100, createdAt: '2026-01-01T00:00:00Z', ...o,
});

const employee: PayrollEmployee = {
  id: 'e1', companyId: 'c', employeeNumber: '1', firstName: 'A', lastName: 'B', employmentType: 'permanent',
  startDate: new Date(2020, 2, 1), dateOfBirth: new Date(1986, 0, 1), uifExcluded: false, medicalAidMainMember: false,
  medicalAidDependantsCount: 0, s18aReceiptHeld: false, taxStatus: 'employee', payBasis: 'monthly',
};
const salary = [{
  component: { id: 'c-3601', name: '3601', sarsSourceCode: '3601', componentType: 'earning', isTaxable: true, isUifApplicable: true, isSdlApplicable: true },
  amount: 20000,
} as EmployeeComponent];

describe('offCycleGarnisheeNotice', () => {
  it('no orders, or an empty list: no notice', () => {
    expect(offCycleGarnisheeNotice(undefined)).toEqual([]);
    expect(offCycleGarnisheeNotice([])).toEqual([]);
  });

  it('one order in force: one info notice naming it', () => {
    expect(offCycleGarnisheeNotice([order({ creditorName: 'Acme Finance', reference: 'A/1' })])).toEqual([{
      code: 'GARNISHEE_TAKEN_BY_REGULAR_RUN', severity: 'info',
      message: 'Garnishee order in force: Acme Finance (A/1). Garnishee instalments are taken by the regular run, not by this off-cycle run.',
    }]);
  });

  it('several orders: still one notice, naming each', () => {
    const r = offCycleGarnisheeNotice([
      order({ id: 'o-1', creditorName: 'Acme Finance', reference: 'A/1' }),
      order({ id: 'o-2', kind: 'maintenance', creditorName: 'Maintenance Court', reference: 'M/2' }),
    ]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ code: 'GARNISHEE_TAKEN_BY_REGULAR_RUN', severity: 'info' });
    expect(r[0].message).toBe('Garnishee order in force: Acme Finance (A/1), Maintenance Court (M/2). '
      + 'Garnishee instalments are taken by the regular run, not by this off-cycle run.');
  });
});

describe('lineGarnisheeOrders: the orders a pay line is calculated with', () => {
  const orders = [order({})];
  const line = (run: { offCycle: boolean; onlySeverance: boolean }) => calculatePayrollLine({
    employee, components: salary, period: { year: 2026, month: 3 }, taxYear: 2027, annualPayrollEstimate: 'defer',
    garnisheeOrders: lineGarnisheeOrders(orders, run),
  });

  it('an off-cycle run (bonus or termination) passes no orders', () => {
    expect(lineGarnisheeOrders(orders, { offCycle: true, onlySeverance: false })).toBeUndefined();
  });

  it('a severance-only line passes no orders', () => {
    expect(lineGarnisheeOrders(orders, { offCycle: false, onlySeverance: true })).toBeUndefined();
  });

  it('a regular line passes the employee\'s orders unchanged', () => {
    expect(lineGarnisheeOrders(orders, { offCycle: false, onlySeverance: false })).toBe(orders);
    expect(lineGarnisheeOrders(undefined, { offCycle: false, onlySeverance: false })).toBeUndefined();
  });

  it('the off-cycle line deducts nothing; the regular line still deducts the instalment', () => {
    const offCycle = line({ offCycle: true, onlySeverance: false });
    const regular = line({ offCycle: false, onlySeverance: false });
    expect(offCycle.garnishees).toEqual([]);
    expect(regular.garnishees.map((g) => g.amount)).toEqual([2000]);
    expect(regular.paye.monthlyPaye).toBe(offCycle.paye.monthlyPaye);
    expect(regular.netPay).toBe(Math.round((offCycle.netPay - 2000) * 100) / 100);
  });
});

/**
 * The run page heads each line result a weekly or fortnightly run can carry (wave 7 FW2) in words, not "Other (CODE)", and
 * still shows each employee's own message: it holds the amounts, the days and what to do.
 */
import { afterEach, describe, expect, it } from 'vitest';
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';

import { PayrollRunWarnings } from '@/components/payroll/PayrollRunWarnings';

afterEach(cleanup);

describe('PayrollRunWarnings on a weekly or fortnightly run', () => {
  it.each([
    ['DIRECTIVE_SLOT_NOT_WITHHELD', /part of the year's tax is on no run/],
    ['COMPONENT_PAID_AT_OLD_FREQUENCY', /already paid by the runs at the old pay frequency/],
    ['COMPONENT_PART_PAID_AT_OLD_FREQUENCY', /paid a different amount by the runs at the old pay frequency/],
    ['FRINGE_BENEFIT_PAID_AS_CASH', /as when this run was approved/],
  ])('%s has a heading, the employee\'s own message, and does not block approval', (code, heading) => {
    render(<PayrollRunWarnings lines={[{ employeeId: 'e1', employeeName: 'Thandi Mokoena', validationResults: [{ code, severity: 'warning', message: 'own words' }] }]} />);
    expect(screen.getByText(heading)).toBeTruthy();
    expect(screen.getByText(/own words/)).toBeTruthy();
    expect(screen.queryByText(/Other \(/)).toBeNull();
    expect(screen.queryByText(/Blocks approval/)).toBeNull();
  });
});

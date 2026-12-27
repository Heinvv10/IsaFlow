/**
 * #1662: the run grid marks the rows of staff FibreFlow sent without weekly hours, who are taken as full-time, so payroll
 * sees it on the row as well as in the banner. Only their rows are marked. `fetch` is stubbed, so the real apiJson runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { line, runBody } from './payroll/payrollRunFixtures';
import { fetchMock, rowOf, serve } from './payroll/payRunGridHarness';

vi.mock('@/components/layout/AppLayout', () => ({
  AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
const route = vi.hoisted(() => ({ id: '11111111-1111-4111-8111-111111111111' }));
vi.mock('next/router', () => ({ useRouter: () => ({ isReady: true, query: { id: route.id }, push: vi.fn() }) }));
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ companyRole: 'admin' }) }));

import PayrollRunDetailPage from '@/../pages/payroll/runs/[id]';

const run = runBody({ lines: [line('1', 'Riaan Smit'), line('2', 'Thandi Nkosi')] });
const externalHours = {
  held: [], onCompanySchedule: { workers: 0, lines: 0 },
  assumedFullTime: [{ workerRef: 'ff-2', workerName: 'Thandi Nkosi', payrollCode: null, employeeId: 'e-2', lines: 2 }],
};
const badges = () => screen.queryAllByTitle('Treated as full-time: no weekly hours');

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('pay run grid: staff treated as full-time', () => {
  it('marks that employee row and no other', async () => {
    serve(() => { throw new Error('nothing is saved here'); }, { run, externalHours });
    render(<PayrollRunDetailPage />);
    await waitFor(() => expect(badges()).toHaveLength(1));
    expect(within(rowOf('Thandi Nkosi')).getByTitle('Treated as full-time: no weekly hours').textContent).toBe('Full-time assumed: no weekly hours');
    expect(within(rowOf('Riaan Smit')).queryByTitle('Treated as full-time: no weekly hours')).toBeNull();
  });

  it('marks the row of an employee linked with no ID check', async () => {
    serve(() => { throw new Error('nothing is saved here'); }, { run, externalHours: {
      held: [], idNotChecked: [{ workerRef: 'ff-1', workerName: 'Riaan', employeeId: 'e-1', employeeNumber: 'E001' }],
    } });
    render(<PayrollRunDetailPage />);
    await waitFor(() => expect(within(rowOf('Riaan Smit')).getByText('ID not checked')).toBeTruthy());
    expect(within(rowOf('Thandi Nkosi')).queryByText('ID not checked')).toBeNull();
  });

  it('marks nothing when nobody is taken as full-time', async () => {
    serve(() => { throw new Error('nothing is saved here'); }, { run, externalHours: { held: [], assumedFullTime: [] } });
    render(<PayrollRunDetailPage />);
    await screen.findByLabelText('Once-off earning, Riaan Smit');
    expect(badges()).toHaveLength(0);
  });
});

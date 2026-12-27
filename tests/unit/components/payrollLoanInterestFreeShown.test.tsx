// An interest_free loan charges no interest, so both loan screens show 0.00%, whatever rate its row holds.
import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ method: 'interest_free' }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: { id: 'l1' }, push: vi.fn(async () => true), back: vi.fn() }) }));
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ activeCompany: { id: 'c1' }, companies: [], isLoading: false }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/lib/apiFetch', async (orig) => ({
  ...(await orig<typeof import('@/lib/apiFetch')>()),
  apiFetch: vi.fn(async (url: string) => {
    const loan = {
      id: 'l1', employeeId: 'e1', loanNumber: 'L-1', description: 'Loan', principal: 12000, outstandingBalance: 12000,
      annualInterestRate: 0.15, termMonths: 12, method: h.method, status: 'active', startDate: '2026-11-01',
      firstPeriodYear: 2026, firstPeriodMonth: 11, totalInterestCharged: 0, totalPrincipalPaid: 0,
    };
    const data = url.endsWith('/l1') ? { loan, schedule: [], payments: [] } : url.includes('/loans') ? [loan] : [];
    return new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }),
}));

import List from '../../../pages/payroll/loans/index';
import Detail from '../../../pages/payroll/loans/[id]';

afterEach(cleanup);

const shown = async (page: ReactNode) => {
  const { container } = render(page as never);
  await screen.findByText(/L-1/);
  return container.textContent;
};

describe.each([['list', <List key="l" />], ['detail', <Detail key="d" />]])('the loan %s page', (_name, page) => {
  it.each([['interest_free', '0.00%'], ['declining_balance', '15.00%']])('shows a %s loan holding 0.15 at %s', async (method, rate) => {
    h.method = method;
    expect(await shown(page)).toContain(rate);
  });
});

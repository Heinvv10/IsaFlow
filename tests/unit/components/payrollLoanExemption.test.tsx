// Why a loan carries no fringe benefit: chosen when the loan is made, and set or removed on the loan's page.
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  posted: [] as Array<{ url: string; body: Record<string, unknown> }>,
  loan: { status: 'active', fringeExemption: null as string | null },
  refusal: '',
}));
vi.mock('next/router', () => ({ useRouter: () => ({ query: { id: 'l1' }, push: vi.fn(async () => true), back: vi.fn() }) }));
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ activeCompany: { id: 'c1' }, companies: [], isLoading: false }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/lib/apiFetch', async (orig) => ({
  ...(await orig<typeof import('@/lib/apiFetch')>()),
  apiFetch: vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (init?.method === 'POST') {
      h.posted.push({ url, body: JSON.parse(init.body ?? '{}') });
      return h.refusal ? reply(400, { success: false, error: { code: 'BAD_REQUEST', message: h.refusal } }) : reply(200, { success: true, data: { id: 'l1' } });
    }
    if (url.endsWith('/employees')) return reply(200, { success: true, data: [{ id: 'e1', employeeNumber: 'E001', firstName: 'Ann', lastName: 'Smith' }] });
    const loan = {
      id: 'l1', employeeId: 'e1', loanNumber: 'L-1', description: 'Loan', principal: 1000, outstandingBalance: 1000,
      annualInterestRate: 0, termMonths: 1, method: 'interest_free', startDate: '2026-11-01', firstPeriodYear: 2026,
      firstPeriodMonth: 11, totalInterestCharged: 0, totalPrincipalPaid: 0, ...h.loan,
    };
    return reply(200, { success: true, data: { loan, schedule: [], payments: [] } });
  }),
}));

import NewPage from '../../../pages/payroll/loans/new';
import DetailPage from '../../../pages/payroll/loans/[id]';

beforeEach(() => { h.posted.length = 0; h.loan = { status: 'active', fringeExemption: null }; h.refusal = ''; });
afterEach(cleanup);

const LABEL = 'No fringe benefit because';
const choose = (option: string) => {
  fireEvent.click(screen.getByRole('combobox', { name: LABEL }));
  fireEvent.click(screen.getByRole('option', { name: option }));
};

describe('a new loan', () => {
  async function createLoan(reason?: string) {
    const { container } = render(<NewPage />);
    await screen.findByText(/E001/);
    fireEvent.change(container.querySelector('select')!, { target: { value: 'e1' } });
    fireEvent.change(screen.getByPlaceholderText('L-0001'), { target: { value: 'L-1' } });
    fireEvent.change(screen.getByPlaceholderText('Bridging loan'), { target: { value: 'Loan' } });
    fireEvent.change(screen.getByLabelText('Principal'), { target: { value: '1000' } });
    if (reason) choose(reason);
    fireEvent.submit(container.querySelector('form')!);
    await waitFor(() => expect(h.posted).toHaveLength(1));
    return h.posted[0]!.body;
  }

  it('carries the benefit unless a reason is chosen', async () => {
    expect((await createLoan()).fringeExemption).toBeNull();
    expect(screen.getByRole('combobox', { name: LABEL }).textContent).toContain('None: the loan carries the benefit');
  });

  it('posts the chosen reason and says what it covers', async () => {
    expect((await createLoan('Casual loan up to R3 000')).fringeExemption).toBe('casual_small');
    expect(screen.getByText(/are not casual, even under R3 000/)).toBeTruthy();
  });
});

describe('the loan page', () => {
  const open = async () => { render(<DetailPage />); await screen.findByText(/L-1 —/); };
  const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save reason' });

  it('sets a reason, and says which pay runs it does not change', async () => {
    await open();
    expect(save().disabled).toBe(true);
    expect(screen.getByText(/Pay runs already approved are not corrected/)).toBeTruthy();
    choose("Employee's own studies");
    fireEvent.click(save());
    await waitFor(() => expect(h.posted).toEqual([{ url: '/api/payroll/loans/l1/exemption', body: { exemption: 'own_studies' } }]));
  });

  it('removes a reason from a settled loan', async () => {
    h.loan = { status: 'settled', fringeExemption: 'own_studies' };
    await open();
    choose('None: the loan carries the benefit');
    fireEvent.click(save());
    await waitFor(() => expect(h.posted[0]?.body).toEqual({ exemption: null }));
  });

  it('shows why the server refused', async () => {
    h.refusal = 'This loan cannot be marked casual.';
    await open();
    choose('Casual loan up to R3 000');
    fireEvent.click(save());
    expect(await screen.findByText('This loan cannot be marked casual.')).toBeTruthy();
  });

  it('offers nothing on a cancelled loan', async () => {
    h.loan = { status: 'cancelled', fringeExemption: null };
    await open();
    expect(screen.queryByRole('combobox', { name: LABEL })).toBeNull();
  });
});

describe('housing loans', () => {
  it('says the exemption for them is not offered yet', async () => {
    render(<NewPage />);
    expect(await screen.findByText(/exemption for housing loans isn.t offered yet/)).toBeDefined();
  });
});

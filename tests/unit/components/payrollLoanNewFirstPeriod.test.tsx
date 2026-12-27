// New payroll loan: the first deduction defaults to NEXT month, in that month's year (#2023).
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ posted: [] as Array<Record<string, unknown>> }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: {}, push: vi.fn(async () => true), back: vi.fn() }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/lib/apiFetch', async (orig) => ({
  ...(await orig<typeof import('@/lib/apiFetch')>()),
  apiFetch: vi.fn(async (_url: string, init?: { method?: string; body?: string }) => {
    const data = init?.method === 'POST'
      ? (h.posted.push(JSON.parse(init.body ?? '{}')), { id: 'l1' })
      : [{ id: 'e1', employeeNumber: 'E001', firstName: 'Ann', lastName: 'Smith' }];
    return new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }),
}));

import Page from '../../../pages/payroll/loans/new';

afterEach(() => { cleanup(); vi.useRealTimers(); h.posted.length = 0; });

describe('New payroll loan first deduction default', () => {
  it.each([
    ['23 Dec', new Date(2026, 11, 23), 'Jan', 2027],
    ['31 Dec', new Date(2026, 11, 31, 23, 59), 'Jan', 2027],
    ['30 Nov', new Date(2026, 10, 30), 'Dec', 2026],
    ['31 Jan', new Date(2026, 0, 31), 'Feb', 2026],
  ])('on %s 2026', async (_label, today, month, year) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(today);
    const { container } = render(<Page />);
    const principal = container.querySelector<HTMLInputElement>('input[type=number]')!;
    fireEvent.change(principal, { target: { value: '12000' } });
    expect((await screen.findAllByRole('row'))[1]!.textContent).toContain(`${month} ${year}`);
    expect(screen.getByDisplayValue(month)).toBeTruthy();
    expect(screen.getByDisplayValue(String(year))).toBeTruthy();
  });

  it('submits January of next year on 23 Dec', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 23));
    const { container } = render(<Page />);
    await screen.findByText(/E001/);
    fireEvent.change(container.querySelector('select')!, { target: { value: 'e1' } });
    fireEvent.change(screen.getByPlaceholderText('L-0001'), { target: { value: 'L-1' } });
    fireEvent.change(screen.getByPlaceholderText('Bridging loan'), { target: { value: 'Loan' } });
    fireEvent.change(container.querySelector('input[type=number]')!, { target: { value: '12000' } });
    fireEvent.submit(container.querySelector('form')!);
    await waitFor(() => expect(h.posted).toHaveLength(1));
    expect(h.posted[0]).toMatchObject({ startDate: '2026-12-23', firstPeriodYear: 2027, firstPeriodMonth: 1 });
  });
});

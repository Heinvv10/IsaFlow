// New payroll loan: the first deduction defaults to NEXT month, in that month's year (#2023).
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/router', () => ({ useRouter: () => ({ query: {}, push: vi.fn(async () => true), back: vi.fn() }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/lib/apiFetch', async (orig) => ({
  ...(await orig<typeof import('@/lib/apiFetch')>()),
  apiFetch: vi.fn(async () => new Response(JSON.stringify({ success: true, data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })),
}));

import Page from '../../../pages/payroll/loans/new';

afterEach(() => { cleanup(); vi.useRealTimers(); });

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
});

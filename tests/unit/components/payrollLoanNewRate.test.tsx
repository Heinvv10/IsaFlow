// New payroll loan: the rate is typed as a percentage; the preview and the POST body use the same fraction.
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

beforeEach(() => { h.posted.length = 0; });
afterEach(cleanup);

const rateBox = () => screen.getByLabelText<HTMLInputElement>('Annual rate (%)');

async function fillForm(rate: string) {
  const { container } = render(<Page />);
  await screen.findByText(/E001/);
  fireEvent.change(container.querySelector('select')!, { target: { value: 'e1' } });
  fireEvent.change(screen.getByPlaceholderText('L-0001'), { target: { value: 'L-1' } });
  fireEvent.change(screen.getByPlaceholderText('Bridging loan'), { target: { value: 'Loan' } });
  fireEvent.change(screen.getByLabelText('Principal'), { target: { value: '12000' } });
  fireEvent.change(rateBox(), { target: { value: rate } });
  return container;
}
// Submit the form itself: happy-dom's step validation swallows a click on the submit button (12000 at step 0.01).
const create = () => fireEvent.submit(screen.getByRole('button', { name: /Create/ }).closest('form')!);
const firstInterest = (c: HTMLElement) => c.querySelector('tbody tr td[data-label="Interest"]')?.textContent?.replace(/\s/g, '') ?? '';

describe('New payroll loan rate', () => {
  it('asks for a percentage, keeps what was typed, and previews and posts 15 as 0.15', async () => {
    const c = await fillForm('15');
    expect(rateBox().placeholder).toBe('e.g. 15');
    expect(rateBox().value).toBe('15');
    expect(firstInterest(c)).toContain('150');
    expect(screen.queryByText(/For 15%, enter 15/)).toBeNull();
    create();
    await waitFor(() => expect(h.posted).toHaveLength(1));
    expect(h.posted[0]!.annualInterestRate).toBe(0.15);
  });

  it('says what a rate under 1 means, so 0.15 is not mistaken for 15%', async () => {
    await fillForm('0.15');
    expect(screen.getByText('This is 0.15% a year. For 15%, enter 15.')).toBeTruthy();
  });

  it.each(['abc', '-5'])('shows an error for %j, previews nothing and posts nothing', async (text) => {
    const c = await fillForm(text);
    expect(screen.getByRole('alert').textContent).toContain('e.g. 15');
    expect(c.querySelector('tbody')).toBeNull();
    create();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.posted).toHaveLength(0);
  });

  it('the preview says what is wrong with a rate of 201, not that the principal or term is missing', async () => {
    await fillForm('201');
    expect(screen.queryByText('Fill principal + term to preview.')).toBeNull();
    expect(screen.getByTestId('preview-empty').textContent).toContain('from 0 to 200');
  });

  it('interest free: the rate is disabled and 0 is posted, even after a rate was typed', async () => {
    const c = await fillForm('15');
    fireEvent.change(c.querySelectorAll('select')[1]!, { target: { value: 'interest_free' } });
    expect(rateBox().disabled).toBe(true);
    create();
    await waitFor(() => expect(h.posted).toHaveLength(1));
    expect(h.posted[0]!.annualInterestRate).toBe(0);
  });
});

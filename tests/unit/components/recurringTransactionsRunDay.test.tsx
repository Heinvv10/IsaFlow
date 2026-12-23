/**
 * #2031: the recurring templates screen shows the day of the month a template is set to run on, not only its next date
 * (a 31st template reads 28 February after January), and lets the user set that day where the next date is a month end.
 */
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

vi.mock('next/router', () => ({
  useRouter: () => ({ isReady: true, pathname: '/accounting/recurring-transactions', query: {}, push: vi.fn(), events: { on: () => {}, off: () => {} } }),
}));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
const company = vi.hoisted(() => ({ companyRole: 'owner', activeCompany: { id: 'co-1', name: 'Co' } }));
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => company }));
vi.mock('@/lib/apiFetch', async (original) => ({ ...await original<typeof import('@/lib/apiFetch')>(), apiFetch: vi.fn() }));

import { apiFetch } from '@/lib/apiFetch';
import RecurringTransactionsPage from '../../../pages/accounting/recurring-transactions';

const T = '11111111-1111-4111-8111-111111111111';
let listed: Record<string, unknown>;
const template = (nextRunDate: string, runDay: number | null, frequency = 'monthly') => ({
  id: T, name: 'Rent', entityType: 'supplier_invoice', frequency, nextRunDate, runDay, lastRunDate: null,
  isActive: true, autoPost: false, templateData: { supplierId: 'x' },
});
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  listed = template('2027-02-28', 31);
  vi.mocked(apiFetch).mockReset().mockImplementation(async (_url, init) =>
    (init?.method === 'PUT' ? json({ success: true, data: { id: T } }) : json({ success: true, data: [listed] })));
});
afterEach(() => { cleanup(); });

const openEdit = async () => {
  render(<RecurringTransactionsPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Rent' }));
};
const saved = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Save Template' }));
  await waitFor(() => expect(vi.mocked(apiFetch).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true));
  const [, init] = vi.mocked(apiFetch).mock.calls.find(([, i]) => i?.method === 'PUT')!;
  return JSON.parse(String(init!.body)) as Record<string, unknown>;
};

describe('the stored day on the list', () => {
  it.each([
    [31, 'Runs on day 31; in shorter months on the last day'],
    [29, 'Runs on day 29; in shorter months on the last day'],
    [28, 'Runs on day 28'],
  ])('day %i reads "%s"', async (runDay, text) => {
    listed = template('2027-02-28', runDay);
    render(<RecurringTransactionsPage />);
    expect(await screen.findByText(text)).toBeTruthy();
  });

  it('a weekly template has no day of the month to show', async () => {
    listed = template('2027-02-28', null, 'weekly');
    render(<RecurringTransactionsPage />);
    await screen.findByText('Rent');
    expect(screen.queryByText(/Runs on day/)).toBeNull();
  });
});

describe('setting the day in the form', () => {
  const picker = () => screen.queryByLabelText('Day of month it runs on') as HTMLSelectElement | null;

  it('at a month end it shows the stored day, offers the later ones, and sends the one chosen', async () => {
    await openEdit();
    expect(picker()!.value).toBe('31');
    expect([...picker()!.options].map((o) => o.value)).toEqual(['28', '29', '30', '31']);
    fireEvent.change(picker()!, { target: { value: '28' } });
    expect(await saved()).toMatchObject({ nextRunDate: '2027-02-28', anchorDay: 28 });
  });

  it('saved untouched, it sends no day', async () => {
    await openEdit();
    expect(await saved()).not.toHaveProperty('anchorDay');
  });

  it('a date that is not a month end has one possible day: nothing to choose', async () => {
    listed = template('2027-02-15', 15);
    await openEdit();
    expect(picker()).toBeNull();
  });
});

describe('a chosen day survives a corrected date', () => {
  const picker = () => screen.getByLabelText('Day of month it runs on') as HTMLSelectElement;
  const typeDate = (text: string) => {
    const box = screen.getByRole('textbox', { name: /next run date/i });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: text } });
    fireEvent.blur(box);
  };

  it('28 chosen, an invalid date typed, then the date corrected: still 28', async () => {
    await openEdit();
    fireEvent.change(picker(), { target: { value: '28' } });
    typeDate('31 Feb 2027');
    typeDate('28 Feb 2027');
    expect(picker().value).toBe('28');
    expect(await saved()).toMatchObject({ nextRunDate: '2027-02-28', anchorDay: 28 });
  });

  it('a chosen day the new date cannot be is neither shown nor sent', async () => {
    await openEdit();
    fireEvent.change(picker(), { target: { value: '28' } });
    typeDate('29 Feb 2028');
    expect(picker().value).toBe('29');
    expect(await saved()).not.toHaveProperty('anchorDay');
  });
});

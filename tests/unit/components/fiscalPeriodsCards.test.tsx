// Fiscal periods tab: the table was 681px wide inside an overflow-hidden card, so below lg Status and the Close / Lock /
// Reopen buttons were clipped and unreachable. It becomes labelled cards below lg; every control is a 44px target and a
// lg:hidden "Select all" stands in for the clipped header checkbox. Class tokens only (happy-dom has no CSS).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('@/components/accounting/fiscal-periods/CloseReadinessChecklist', () => ({ CloseReadinessChecklist: () => null }));
vi.mock('@/components/accounting/fiscal-periods/CreateYearModal', () => ({ CreateYearModal: () => null }));

import { apiFetch } from '@/lib/apiFetch';
import { FiscalPeriodsTab } from '@/components/accounting/dashboard/FiscalPeriodsTab';

useApiJsonOverMock();
afterEach(cleanup);

const cls = (el: Element) => el.className.split(/\s+/);
const base = { periodNumber: 1, fiscalYear: 2026, createdAt: '2026-01-01', updatedAt: '2026-01-01' };
const OPEN = { ...base, id: 'p-open', periodName: 'January 2026', startDate: '2026-01-01', endDate: '2026-01-31', status: 'open' };
const CLOSED = { ...base, id: 'p-closed', periodName: 'February 2026', startDate: '2026-02-01', endDate: '2026-02-28', status: 'closed' };
const LOCKED = { ...base, id: 'p-locked', periodName: 'March 2026', startDate: '2026-03-01', endDate: '2026-03-31', status: 'locked' };

function serve() {
  vi.mocked(apiFetch).mockReset().mockImplementation(async () =>
    new Response(JSON.stringify({ success: true, data: [OPEN, CLOSED, LOCKED] }), { status: 200 }));
}
const rowOf = (name: string) => screen.getByText(name).closest('tr')!;

describe('fiscal periods tab cards', () => {
  it('is a card table with a label on every cell except the period name', async () => {
    serve();
    render(<FiscalPeriodsTab />);
    await screen.findByText('January 2026');
    const table = screen.getByRole('table');
    expect(cls(table)).toContain('table-cards');
    const labels = [...table.querySelectorAll('tbody tr:first-child td')].map((td) => td.getAttribute('data-label'));
    expect(labels).toEqual(['Select', null, 'Year', 'Start Date', 'End Date', 'Status', 'Actions']);
  });

  it('row checkbox, Close, Lock and Reopen are 44px targets below lg', async () => {
    serve();
    render(<FiscalPeriodsTab />);
    await screen.findByText('January 2026');
    const box = screen.getByRole('checkbox', { name: 'Select January 2026' });
    // lg:contents keeps the wrapper out of the desktop layout; justify-end keeps the box flush with the card's right edge
    expect(cls(box.parentElement as Element)).toEqual(expect.arrayContaining(['max-lg:min-h-11', 'max-lg:min-w-11', 'max-lg:justify-end', 'lg:contents']));
    expect(cls(box.closest('td') as Element)).toContain('max-lg:items-center'); // label sits beside the box, not above it
    for (const [name, btn] of [
      ['Close', within(rowOf('January 2026')).getByRole('button', { name: 'Close' })],
      ['Lock', within(rowOf('February 2026')).getByRole('button', { name: 'Lock' })],
      ['Reopen', within(rowOf('February 2026')).getByRole('button', { name: 'Reopen' })],
    ] as const) {
      expect(cls(btn), name).toContain('max-lg:min-h-11');
    }
  });

  it('has a lg:hidden Select all button that selects every period', async () => {
    serve();
    render(<FiscalPeriodsTab />);
    await screen.findByText('January 2026');
    const all = screen.getByRole('button', { name: /^select all/i });
    expect(cls(all)).toContain('max-lg:min-h-11');
    expect(cls(all.parentElement as Element)).toContain('lg:hidden');
    expect(all.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(all);
    expect(all.getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByRole('checkbox', { name: 'Select March 2026' }) as HTMLInputElement).checked).toBe(true);
  });
});

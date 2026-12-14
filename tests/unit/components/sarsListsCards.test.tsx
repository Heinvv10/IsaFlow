// SARS filing lists (Compliance Calendar "recent filings" + Submissions): tables become labelled cards below lg; the
// Type cell is the card heading; the View button is a 44px target; empty/loading rows are centred and padded under the
// card CSS (needs ! to beat its specificity). Class tokens only (happy-dom has no CSS).
import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ items: [] as unknown[] }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/lib/apiFetch', async (orig) => ({
  ...(await orig<typeof import('@/lib/apiFetch')>()),
  apiFetch: vi.fn(async () => new Response(JSON.stringify({ success: true, data: { items: state.items, deadlines: [], submissions: state.items } }), { status: 200, headers: { 'Content-Type': 'application/json' } })),
}));

vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ companyRole: 'viewer' }) }));
vi.mock('@/hooks/useVatRegistration', () => ({ useVatRegistration: () => ({ isRegistered: true }) }));
vi.mock('@/components/accounting/sars/useSarsOverview', async (orig) => ({
  ...(await orig<typeof import('@/components/accounting/sars/useSarsOverview')>()),
  useSarsOverview: () => ({ events: [], submissions: state.items, marksUnavailable: false, submissionsUnavailable: false, loading: false, error: '', refresh: () => {} }),
}));

import Submissions from '../../../pages/accounting/sars/submissions';
import Calendar from '../../../pages/accounting/sars/index';

const sub = (id: string) => ({ id, formType: 'VAT201', periodStart: '2026-01-01', periodEnd: '2026-02-28', status: 'submitted', efilingChannel: 'manual', submissionReference: `REF-${id}`, submittedAt: '2026-03-01T08:00:00Z', createdAt: '2026-03-01T08:00:00Z' });
afterEach(() => { cleanup(); state.items = []; });
const cls = (el: Element) => el.className.split(/\s+/);
const labelsOf = (row: Element) => [...row.querySelectorAll('td')].map((td) => td.getAttribute('data-label'));

describe('Submissions list on touch', () => {
  it('is a card table; Type is the heading; every other cell is labelled like its header', async () => {
    state.items = [sub('1'), sub('2')];
    const { container } = render(<Submissions />);
    await screen.findByText('REF-1');
    const table = container.querySelector('table')!;
    expect(cls(table)).toContain('table-cards');
    expect([...table.querySelectorAll('thead th')].map((t) => t.textContent)).toEqual(['Type', 'Period', 'Status', 'SARS Reference', 'Filed / recorded', 'Created', 'Actions']);
    for (const r of table.querySelectorAll('tbody tr')) expect(labelsOf(r)).toEqual([null, 'Period', 'Status', 'SARS Reference', 'Filed / recorded', 'Created', 'Actions']);
  });

  it('View is a 44px target', async () => {
    state.items = [sub('1')];
    render(<Submissions />);
    await screen.findByText('REF-1');
    const btn = screen.getByRole('button', { name: /^view vat201/i });
    expect(cls(btn)).toContain('max-lg:min-h-11');
  });

  it('the empty row is padded and centred under the card CSS', async () => {
    const { container } = render(<Submissions />);
    const cell = await screen.findByText(/No filing records found/);
    expect(cls(cell)).toEqual(expect.arrayContaining(['max-lg:!py-8', 'max-lg:!text-center']));
    expect(container.querySelector('table')).not.toBeNull();
  });
});

describe('Compliance Calendar recent filings on touch', () => {
  it('is a card table with labelled cells', async () => {
    state.items = [sub('1')];
    render(<Calendar />);
    const table = (await screen.findByText('REF-1')).closest('table')!;
    expect(cls(table)).toContain('table-cards');
    for (const r of table.querySelectorAll('tbody tr')) expect(labelsOf(r)).toEqual([null, 'Period', 'Status', 'Reference', 'Created']);
  });

  it('the empty row is padded and centred under the card CSS', async () => {
    render(<Calendar />);
    const cell = await screen.findByText(/No filing records yet/);
    expect(cls(cell)).toEqual(expect.arrayContaining(['max-lg:!py-8', 'max-lg:!text-center']));
  });
});

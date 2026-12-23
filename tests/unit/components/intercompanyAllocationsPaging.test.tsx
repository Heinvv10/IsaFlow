// Bills > Intercompany, "Payments from your group" (#1804): the payments beyond the newest 100 are reached with Next / Previous; the range
// describes the rows shown; the other filter starts at its first page; a page emptied by an action steps back; a failed page keeps the rows.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
useApiJsonOverMock();
// The real limit is thousands of pages in: a test can lower it (undefined: the real one).
const cap = vi.hoisted(() => ({ value: undefined as number | undefined }));
vi.mock('@/modules/accounting/services/intercompany/inboxTypes', async (original) => {
  const real = await original<typeof import('@/modules/accounting/services/intercompany/inboxTypes')>();
  return { ...real, get INBOX_MAX_OFFSET() { return cap.value ?? real.INBOX_MAX_OFFSET; } };
});

import { apiFetch } from '@/lib/apiFetch';
import { INBOX_MAX_OFFSET } from '@/modules/accounting/services/intercompany/inboxTypes';
import { parseInboxQuery } from '@/modules/accounting/services/intercompany/inboxValidation';
import { AllocationInboxSection } from '@/components/accounting/intercompany/AllocationInboxSection';
import { envelope, failure } from './intercompanyFixtures';
import { alloc } from './intercompanyInboxFixtures';

const payments = (n: number, prefix: string) => Array.from({ length: n }, (_, k) => alloc({ id: `${prefix}-${k + 1}`, paymentNumber: `${prefix}-${k + 1}` }));
let lists: Record<string, ReturnType<typeof payments>>;
/** Offsets whose load fails. */
let down: Set<number>;

beforeEach(() => {
  lists = { open: payments(201, 'SP'), handled: payments(150, 'HD') };
  down = new Set();
  cap.value = undefined;
  vi.mocked(apiFetch).mockReset();
  vi.mocked(apiFetch).mockImplementation(async (url: unknown, init?: unknown) => {
    const u = new URL(String(url), 'http://x');
    if ((init as RequestInit | undefined)?.method === 'POST') {
      lists.open = lists.open!.filter((i) => !u.pathname.includes(`/${i.id}/`));
      return envelope({});
    }
    const [limit, offset] = [Number(u.searchParams.get('limit')), Number(u.searchParams.get('offset'))];
    if (down.has(offset)) return failure('Down', 500);
    const all = lists[u.searchParams.get('filter')!]!;
    return envelope({ items: all.slice(offset, offset + limit), total: all.length, allocationCount: lists.open!.length, loanClearingEnabled: true });
  });
});

const section = (filter: 'open' | 'handled') => <AllocationInboxSection filter={filter} canWrite onNotice={() => undefined} />;
const loads = () => vi.mocked(apiFetch).mock.calls.map(([u]) => String(u)).filter((u) => u.includes('/allocations?')).map((u) => u.split('?')[1]);
const button = (name: 'Previous' | 'Next') => screen.getByRole('button', { name: `${name} payments from your group` });
const next = async (range: string) => { fireEvent.click(button('Next')); await screen.findByText(range); };

describe('paging the payments from the group', () => {
  it('Next asks the next offset and shows its rows; Previous is off on the first page and Next on the last', async () => {
    render(section('open'));
    await screen.findByText('Showing 1-100 of 201');
    expect(button('Previous')).toBeDisabled();
    await next('Showing 101-200 of 201');
    expect(loads()).toEqual(['filter=open&limit=100&offset=0', 'filter=open&limit=100&offset=100']);
    expect(screen.getByText('SP-101')).toBeInTheDocument();
    expect(screen.queryByText('SP-100')).toBeNull();
    expect(button('Previous')).toBeEnabled();
    await next('Showing 201-201 of 201');
    expect(button('Next')).toBeDisabled();
    fireEvent.click(button('Previous'));
    await screen.findByText('Showing 101-200 of 201');
  });

  it('a list that fits on one page has no pager', async () => {
    lists.open = payments(100, 'SP');
    render(section('open'));
    await screen.findByText('SP-100');
    expect(screen.queryByText(/^Showing /)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next payments from your group' })).toBeNull();
  });

  it('the other filter starts at its first page (its second page is never asked), and so does the first one on the way back', async () => {
    const { rerender } = render(section('open'));
    await screen.findByText('Showing 1-100 of 201');
    await next('Showing 101-200 of 201');
    rerender(section('handled'));
    await screen.findByText('Showing 1-100 of 150');
    rerender(section('open'));
    await screen.findByText('Showing 1-100 of 201');
    expect(loads().slice(2)).toEqual(['filter=handled&limit=100&offset=0', 'filter=open&limit=100&offset=0']);
  });

  it('dismissing the only payment of the last page steps back to the page before it', async () => {
    lists.open = payments(101, 'SP');
    render(section('open'));
    await screen.findByText('Showing 1-100 of 101');
    await next('Showing 101-101 of 101');
    fireEvent.click(within(screen.getByTestId('allocation-row')).getByRole('button', { name: /^Dismiss payment SP-101/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss payment' }));
    await screen.findByText('SP-100');
    expect(loads().slice(-2)).toEqual(['filter=open&limit=100&offset=100', 'filter=open&limit=100&offset=0']);
  });

  it.each([
    ['its new last page', 150, 100, 'Showing 101-150 of 150'],
    ['its first page when a full page is left', 100, 0, null],
    ['its first page when nothing is left', 0, 0, null],
  ])('a list that shrank by several pages goes straight to %s', async (_, left, offset, range) => {
    lists.open = payments(501, 'SP');
    render(section('open'));
    await screen.findByText('Showing 1-100 of 501');
    for (const range of ['101-200', '201-300', '301-400', '401-500']) await next(`Showing ${range} of 501`);
    lists.open = payments(left, 'SP');
    fireEvent.click(button('Next'));
    await waitFor(() => expect(screen.queryByText('SP-401')).toBeNull());
    if (range) expect(screen.getByText(range)).toBeInTheDocument();
    expect(screen.queryAllByTestId('allocation-row')).toHaveLength(left - offset);
    expect(loads().slice(5)).toEqual(['filter=open&limit=100&offset=500', `filter=open&limit=100&offset=${offset}`]);
  });

  it('empty pages under a total that says otherwise step back to the first page and stop', async () => {
    render(section('open'));
    await screen.findByText('Showing 1-100 of 201');
    await next('Showing 101-200 of 201');
    vi.mocked(apiFetch).mockImplementation(async () => envelope({ items: [], total: 900, allocationCount: 0, loanClearingEnabled: true }));
    fireEvent.click(button('Next'));
    await waitFor(() => expect(screen.queryByTestId('allocation-table')).toBeNull());
    expect(loads().slice(2)).toEqual([200, 100, 0].map((o) => `filter=open&limit=100&offset=${o}`));
  });

  it('Next is off on the last page the API accepts, though the list goes on', async () => {
    cap.value = 199;
    render(section('open'));
    await screen.findByText('Showing 1-100 of 201');
    await next('Showing 101-200 of 201');
    expect(button('Next')).toBeDisabled();
    expect(button('Previous')).toBeEnabled();
  });

  it('a later page counted after others handled earlier rows keeps the pager: Previous works and the total covers the rows shown', async () => {
    render(section('open'));
    await screen.findByText('Showing 1-100 of 201');
    // rows and total are read separately: the rows of page two, then a total of 100
    vi.mocked(apiFetch).mockImplementationOnce(async () =>
      envelope({ items: lists.open!.slice(100, 200), total: 100, allocationCount: 100, loanClearingEnabled: true }));
    fireEvent.click(button('Next'));
    await screen.findByText('SP-101');
    expect(screen.getByText('Showing 101-200 of 200')).toBeInTheDocument();
    expect(button('Next')).toBeDisabled();
    expect(button('Previous')).toBeEnabled();
    fireEvent.click(button('Previous'));
    await screen.findByText('Showing 1-100 of 201');
    expect(screen.getByText('SP-1')).toBeInTheDocument();
    expect(loads().at(-1)).toBe('filter=open&limit=100&offset=0');
  });

  it('the largest offset is the largest one the API accepts', () => {
    expect(parseInboxQuery({ offset: String(INBOX_MAX_OFFSET) })).toMatchObject({ ok: true, value: { offset: INBOX_MAX_OFFSET } });
    expect(parseInboxQuery({ offset: String(INBOX_MAX_OFFSET + 1) }).ok).toBe(false);
  });

  it('a page that fails to load keeps the rows and their range, with the pager off until Try again loads it', async () => {
    render(section('open'));
    await screen.findByText('Showing 1-100 of 201');
    down.add(100);
    fireEvent.click(button('Next'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Payments from your group: Down');
    expect(screen.getByText('Showing 1-100 of 201')).toBeInTheDocument();
    expect(screen.getByText('SP-1')).toBeInTheDocument();
    expect(button('Next')).toBeDisabled();
    down.clear();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Showing 101-200 of 201');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

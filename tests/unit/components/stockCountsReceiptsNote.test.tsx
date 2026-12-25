/**
 * Where a tracked item's quantity is shown, the page says what it counts, in visible text (not a tooltip): the items list, the item, and the
 * whole Item Movement report. An untracked item does not say it. New Item has an opening quantity but no way to switch tracking on.
 */
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';

configure({ asyncUtilTimeout: 4000 });
vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: { itemId: 'i1' }, isReady: true, push: vi.fn(), replace: vi.fn(async () => true) }) }));
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ activeCompany: { name: 'Demo Co' }, companyRole: 'owner', companyId: 'c1' }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/accounting/RecordNavigation', () => ({ RecordNavigation: () => null }));
vi.mock('@/components/accounting/items/BundleEditor', () => ({ BundleEditor: () => null }));

import { apiFetch } from '@/lib/apiFetch';
import ItemsPage from '../../../pages/accounting/items/index';
import ItemPage from '../../../pages/accounting/items/[itemId]';
import NewItemPage from '../../../pages/accounting/items/new';
import MovementPage from '../../../pages/accounting/reports/item-movement';

const NOTE = 'Counts goods received only; sales are not taken off yet.';
const item = (id: string, tracked: boolean, over = {}) => ({
  id, code: `IT-${id}`, description: `Item ${id}`, item_type: 'physical', category_id: null, category_name: null, selling_price_excl: 100, cost_price: 60,
  current_qty: 5, inventory_tracked: tracked, is_active: true, is_bundle: false, unit: 'm', created_at: '2026-01-01', ...over,
});
const answer = (data: unknown) => vi.mocked(apiFetch).mockImplementation(async (url) =>
  new Response(JSON.stringify({ success: true, data: String(url).includes('item-categories') ? [] : data }), { status: 200 }));

useApiJsonOverMock();
beforeEach(() => { vi.mocked(apiFetch).mockReset(); });
afterEach(() => { cleanup(); });

describe('what a tracked quantity counts', () => {
  it('the items list says it in the quantity cell of each tracked item, and of no other', async () => {
    answer([item('1', true), item('2', false), item('3', false, { item_type: 'service' })]);
    render(<ItemsPage />);
    const cell = async (code: string) => (await screen.findByText(code)).closest('tr')!.querySelector('td[data-label="Qty on Hand"]') as HTMLElement;
    const note = within(await cell('IT-1')).getByText(NOTE);
    expect(note.className).not.toMatch(/\bhidden\b|sr-only/);
    expect((await cell('IT-1')).textContent).toContain('5 m');
    for (const code of ['IT-2', 'IT-3']) expect((await cell(code)).textContent, code).not.toContain('goods received');
    expect(screen.getAllByText(NOTE)).toHaveLength(1);
  });

  it('the item says it under Qty on Hand when tracked, at 0 too, and not otherwise', async () => {
    for (const [tracked, qty] of [[true, '5.0000'], [true, '0.0000'], [false, '5.0000']] as const) {
      answer(item('i1', tracked, { current_qty: qty }));
      render(<ItemPage />);
      const card = (await screen.findByText('Qty on Hand')).parentElement!;
      expect(within(card).queryAllByText(NOTE), `${tracked} ${qty}`).toHaveLength(tracked ? 1 : 0);
      expect(screen.queryAllByText(NOTE)).toHaveLength(tracked ? 1 : 0);
      cleanup();
    }
  });

  it('the Item Movement report says it for the whole report, with rows or without, and no longer calls itself an in and out log', async () => {
    answer([]);
    render(<MovementPage />);
    expect(await screen.findByText('No stock movements for this period')).toBeTruthy();
    expect(screen.getAllByText(NOTE)).toHaveLength(1);
    expect(document.body.textContent).not.toContain('in/out');
  });
});

describe('New Item', () => {
  it('takes an opening quantity and has no way to switch tracking on: no control, and nothing sent', async () => {
    answer([]);
    render(<NewItemPage />);
    expect((await screen.findAllByText('Opening Balances')).length).toBeGreaterThan(0);
    expect(document.querySelector('[name*="track"], [id*="track"]')).toBeNull();
    expect(document.body.textContent).not.toMatch(/track/i);
    fireEvent.submit(document.querySelector('form')!);
    const post = () => vi.mocked(apiFetch).mock.calls.find(([, init]) => init?.method === 'POST');
    await waitFor(() => expect(post()).toBeTruthy());
    const sent = JSON.parse(String(post()![1]!.body)) as Record<string, unknown>;
    expect(sent).toHaveProperty('opening_qty');
    expect(sent).not.toHaveProperty('inventory_tracked');
  });
});

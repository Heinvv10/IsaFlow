/** The Purchases by Item page: the quantity total has no float noise, the unlinked row shows no average, and it says what it counts. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, render, screen } from '@testing-library/react';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';

configure({ asyncUtilTimeout: 4000 });
vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('next/router', () => ({ useRouter: () => ({ query: {}, isReady: true, push: vi.fn(), replace: vi.fn(async () => true) }) }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));

import { apiFetch } from '@/lib/apiFetch';
import PurchasesByItem from '../../../pages/accounting/reports/purchases-by-item';

useApiJsonOverMock();
afterEach(() => { cleanup(); });

const ROWS = [
  { id: 'p1', kind: 'product', itemCode: 'P-1', name: 'Widget', category: 'Cables', poCount: 1, qtyOrdered: 1.1, totalCost: 11, avgCost: 10 },
  { id: 'i1', kind: 'item', itemCode: 'P-1', name: 'Widget', category: 'Cables', poCount: 1, qtyOrdered: 0, totalCost: 0, avgCost: 0 },
  { id: 'unlinked', kind: 'unlinked', itemCode: '', name: 'Not linked to a product or item (1 line)', category: '', poCount: 1, qtyOrdered: 2.2, totalCost: 22, avgCost: 0 },
];
const show = async () => {
  vi.mocked(apiFetch).mockImplementation(async () => new Response(JSON.stringify({ success: true, data: ROWS }), { status: 200 }));
  const view = render(<PurchasesByItem />);
  await screen.findAllByText('Widget');
  return view;
};
const cell = (row: Element, label: string) => row.querySelector(`[data-label="${label}"]`)!.textContent;

describe('the Purchases by Item page', () => {
  it('totals 1.1 + 2.2 as 3.3', async () => {
    const { container } = await show();
    expect(cell(container.querySelector('tfoot tr')!, 'Qty Ordered')).toBe('3.3');
  });

  it('shows no average on the unlinked row, and one on a product row', async () => {
    await show();
    expect(cell(screen.getAllByText('Widget')[0]!.closest('tr')!, 'Avg Cost')).toMatch(/10[.,]00/);
    expect(cell(screen.getByText(/^Not linked/).closest('tr')!, 'Avg Cost')).toBe('');
  });

  it('on a phone card, the unlinked row has a heading and no empty Avg Cost line; the desktop table is unchanged', async () => {
    await show();
    const unlinked = screen.getByText(/^Not linked to/).closest('tr')!;
    // The card's heading is the cell without a label (the code): blank for this row, so it gets text shown below lg only.
    const heading = unlinked.querySelector('td:not([data-label])')!;
    expect(heading.textContent).toBe('Unlinked lines');
    expect(heading.firstElementChild!.className.split(' ')).toContain('lg:hidden');
    expect(unlinked.querySelector('[data-label="Avg Cost"]')!.className.split(' ')).toContain('max-lg:!hidden');
    const product = screen.getAllByText('Widget')[0]!.closest('tr')!;
    expect(product.querySelector('td:not([data-label])')!.textContent).toBe('P-1');
    expect(product.querySelector('[data-label="Avg Cost"]')!.className.split(' ')).not.toContain('max-lg:!hidden');
  });

  it('on a phone card, a row without a category has no empty Category line', async () => {
    await show();
    const classes = (name: RegExp | string) => screen.getAllByText(name)[0]!.closest('tr')!.querySelector('[data-label="Category"]')!.className.split(' ');
    expect(classes(/^Not linked to/)).toContain('max-lg:!hidden');
    expect(classes('Widget')).not.toContain('max-lg:!hidden');
  });

  it('tells a product from a catalogue item with the same code and name', async () => {
    const { container } = await show();
    const names = [...container.querySelectorAll('tbody tr')].map((row) => cell(row, 'Item'));
    expect(names).toEqual(['Widget Product', 'Widget Catalogue item', 'Not linked to a product or item (1 line)']);
  });

  it('says bills without an order, credit notes and returns are not in it', async () => {
    await show();
    expect(screen.getByText(/Purchase orders only: bills without an order, supplier credit notes and returns are not included/)).toBeTruthy();
  });

  it('says closed orders count in full', async () => {
    await show();
    expect(screen.getByText(/Closed orders count at their full ordered quantity, even if not everything was delivered/)).toBeTruthy();
  });
});

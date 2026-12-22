/**
 * The line an unchecked file gets in the preview, with its totals, before anything is imported. Rendered and driven
 * through a real file pick and preview.
 */
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/toast', () => ({ notify: { info: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/lib/apiFetch', async (original) => ({ ...await original<typeof import('@/lib/apiFetch')>(), apiFetch: vi.fn() }));
vi.mock('@/components/accounting/bank/BankAccountSelector', async () => {
  const React = await import('react');
  return {
    BankAccountSelector: ({ onChange }: { onChange: (id: string, o: unknown) => void }) => {
      React.useEffect(() => {
        onChange('bank-1', { id: 'bank-1', label: '1000 - Bank', accountName: 'Bank', accountCode: '1000', accountNumberLast4: '', parentAccountId: null });
      }, []); // eslint-disable-line react-hooks/exhaustive-deps
      return null;
    },
  };
});

import { apiFetch } from '@/lib/apiFetch';
import { BulkImportPanel } from '@/components/accounting/bank/BulkImportPanel';

const NOTE = 'The amounts could not be checked against balances, so nothing will be posted automatically.';
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });

/** `open*` files are unchecked, with the given totals. */
function pick(totals: object, ...names: string[]) {
  vi.mocked(apiFetch).mockImplementation(async (_url, init) => {
    const { filename } = JSON.parse(String(init?.body)) as { filename: string };
    const open = filename.startsWith('open');
    return ok({
      filename, detectedBank: 'Generic', extractedAccountNumber: null, accountMatch: 'match', dateRange: null,
      totalParsed: 2, duplicatesVsDb: 0, rowHashes: [filename], sampleTransactions: [], warnings: [],
      notes: open ? [NOTE] : [], ...(open ? { uncheckedFile: totals } : {}),
    });
  });
  const view = render(<BulkImportPanel />);
  fireEvent.change(view.container.querySelector('input[accept]') as HTMLInputElement,
    { target: { files: names.map((n) => new File(['x'], n, { type: 'text/csv' })) } });
  return view;
}
const text = (element: Element) => element.textContent!.replace(/\u00A0/g, ' ');
const LINE = /These amounts could not be checked|already imported\.$/;

afterEach(() => cleanup());

describe('bulk import panel: a file that could not be checked', () => {
  it('shows one plain line with the totals for it, and none for a checked file; both are ready to import', async () => {
    pick({ newLines: 3, totalIn: 25000, totalOut: 10.1 }, 'open.csv', 'fine.csv');
    const button = await screen.findByRole('button', { name: /Import 2 statements/ }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    const lines = screen.getAllByText(LINE);
    expect(lines).toHaveLength(1);
    expect(text(lines[0]!)).toBe('These amounts could not be checked against balances. 3 new lines in this file, R 25 000.00 in, R 10.10 out.'
      + ' Compare the totals with your statement. This import will not post anything automatically.');
    expect(screen.getAllByRole('status')).toContain(lines[0]); // announced when it appears
    expect(lines[0]!.closest('li')!.textContent).toContain('open.csv');
    expect(lines[0]!.className).not.toMatch(/rose|amber/);
    expect(screen.queryByText(NOTE)).toBeNull(); // the line stands in the note's place
    expect(screen.queryByRole('checkbox', { name: LINE })).toBeNull();
  });
  it('says "1 new line" for one', async () => {
    pick({ newLines: 1, totalIn: 0, totalOut: 20 }, 'open.csv');
    expect(text(await screen.findByText(LINE))).toContain(' 1 new line in this file, R 0.00 in, R 20.00 out. ');
  });
  it('says the lines are already imported, and asks for no comparison, when there is no new one', async () => {
    pick({ newLines: 0, totalIn: 0, totalOut: 0 }, 'open.csv');
    expect(text(await screen.findByText(LINE))).toBe('All lines in this file are already imported.');
  });
});

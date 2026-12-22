/**
 * A note from the preview or the import (`data.notes`) is shown under its file in a neutral style; the import counts
 * as successful, with no problem toast. Rendered and driven through a real file pick, preview and commit.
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
import { notify } from '@/utils/toast';
import { BulkImportPanel } from '@/components/accounting/bank/BulkImportPanel';

const NOTE = 'The first line could not be checked, because the file has no opening balance.';
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
const preview = {
  filename: 'sept.csv', detectedBank: 'Generic', extractedAccountNumber: null, accountMatch: 'match',
  dateRange: { from: '2026-09-08', to: '2026-09-09' }, totalParsed: 2, duplicatesVsDb: 0, rowHashes: ['h1', 'h2'],
  sampleTransactions: [], warnings: [],
};

afterEach(() => cleanup());

describe('bulk import panel: a note on an imported file', () => {
  it('shows the note, neutral, and reports a successful import', async () => {
    vi.mocked(apiFetch).mockImplementation(async (url) => ok(String(url).includes('bulk-preview') ? preview : {
      filename: 'sept.csv', status: 'imported', bulkImportId: 'b', bulkSequence: 1, batchId: 'batch-1',
      transactionCount: 2, duplicateCount: 0, totalParsed: 2, appliedRules: 0, warnings: [], notes: [NOTE], autoPost: { warnings: [] },
    }));
    const { container } = render(<BulkImportPanel />);
    fireEvent.change(container.querySelector('input[accept]') as HTMLInputElement,
      { target: { files: [new File(['x'], 'sept.csv', { type: 'text/csv' })] } });
    const button = await screen.findByRole('button', { name: /Import 1 statement/ });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);

    const note = await screen.findByText(NOTE);
    expect(note.className).not.toMatch(/rose|amber/);
    await waitFor(() => expect(notify.success).toHaveBeenCalledWith('Imported 1 statement', '2 transactions added.'));
    expect(notify.warning).not.toHaveBeenCalled();
    expect(screen.getByText('Imported 2')).toBeTruthy();
    expect(container.textContent).not.toMatch(/with problems|check below/);
  });

  it('shows the preview\'s note before anything is imported', async () => {
    const note = 'The amounts could not be checked against balances, so nothing was posted automatically.';
    vi.mocked(apiFetch).mockImplementation(async () => ok({ ...preview, notes: [note] }));
    const { container } = render(<BulkImportPanel />);
    fireEvent.change(container.querySelector('input[accept]') as HTMLInputElement,
      { target: { files: [new File(['x'], 'sept.csv', { type: 'text/csv' })] } });
    expect((await screen.findByText(note)).className).not.toMatch(/rose|amber/);
  });
});

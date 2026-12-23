/**
 * A second reading of a file that fails inside the answer: the preview route says 200 with accountMatch 'parse_error'
 * for a file it cannot parse. Driven through a real file pick.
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

const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
const WHY = 'No transactions could be read from this file';
/** The preview route's answer for a file it cannot parse. */
const unreadable = (filename: string) => ({
  filename, detectedBank: null, extractedAccountNumber: null, accountMatch: 'parse_error', mismatchReason: WHY,
  dateRange: null, totalParsed: 0, duplicatesVsDb: 0, rowHashes: [], sampleTransactions: [], warnings: [WHY],
});
const commits: string[] = [];

/** `stored.csv` has every line in the account. `reads` scripts its readings: true parses, false does not, 500 fails. */
function pick(names: string[], reads: Array<boolean | 500>, extra: object = {}) {
  commits.length = 0;
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    const { filename } = JSON.parse(String(init?.body)) as { filename: string };
    if (!String(url).includes('bulk-preview')) {
      commits.push(filename);
      return ok({ filename, status: 'imported', transactionCount: 1, warnings: [], autoPost: { warnings: [] } });
    }
    const stored = filename === 'stored.csv';
    const read = stored ? reads.shift() : true;
    if (read === 500) return new Response(JSON.stringify({ success: false, error: { message: 'The server is busy' } }), { status: 500 });
    if (read === false) return ok(unreadable(filename));
    return ok({
      filename, detectedBank: 'Generic', extractedAccountNumber: null, accountMatch: 'inconclusive', dateRange: null,
      totalParsed: 3, duplicatesVsDb: stored ? 3 : 0, rowHashes: [filename], sampleTransactions: [], warnings: [], notes: [],
      ...extra,
    });
  });
  const view = render(<BulkImportPanel />);
  fireEvent.change(view.container.querySelector('input[accept]') as HTMLInputElement,
    { target: { files: names.map((n) => new File(['x'], n, { type: 'text/csv' })) } });
}
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
const importButton = () => screen.findByRole('button', { name: /Import 1 statement/ }) as Promise<HTMLButtonElement>;

afterEach(() => cleanup());

describe('bulk import panel: a second reading answered as unreadable', () => {
  it('does not let a file with nothing new block the others, twice over', async () => {
    pick(['stored.csv', 'fine.csv'], [true, false, false]);
    await press('Check again');
    await screen.findByText('Parse error');
    await press('Retry parse');
    await screen.findByText('Parse error');
    expect(screen.getByText(WHY)).toBeTruthy();
    expect(screen.queryByText(/blocking/)).toBeNull();
    const button = await importButton();
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await screen.findByText('Imported 1');
    expect(commits).toEqual(['fine.csv']);
  });
  it('still blocks on a file unreadable from the first reading, and when it is tried again', async () => {
    pick(['stored.csv', 'fine.csv'], [false, false]);
    await screen.findByText('1 blocking');
    expect((await importButton()).disabled).toBe(true);
    await press('Retry parse');
    expect(await screen.findByText('1 blocking')).toBeTruthy();
    expect((await importButton()).disabled).toBe(true);
  });
  it('keeps no reason from the reading before a failed retry', async () => {
    pick(['stored.csv'], [false, 500]);
    expect(await screen.findByText(WHY)).toBeTruthy();
    await press('Retry parse');
    expect(await screen.findByText('The server is busy')).toBeTruthy();
    expect(screen.queryByText(WHY)).toBeNull();
  });
  it('says of a file whose account was not compared only that', async () => {
    pick(['fine.csv'], []);
    expect(await screen.findByText('Account not compared')).toBeTruthy();
  });
  const TOTAL = 'This file has a total line whose figure was not checked.';
  it.each([
    ['a checked file', 'fine.csv', {}],
    ['a file with nothing new', 'stored.csv', {}],
    ['an unchecked file', 'fine.csv', { uncheckedFile: { newLines: 3, totalIn: 1, totalOut: 1 } }],
  ])('keeps the total line note in sight for %s', async (_which, name, more) => {
    pick([name], [], { notes: ['Some other note', TOTAL], ...more });
    expect(await screen.findByText(TOTAL)).toBeTruthy();
  });
});

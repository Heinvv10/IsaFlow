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

const commits: string[] = [];
/**
 * `open*` files are unchecked, with the given totals. `*stored*` files have `stored` of their lines in the account.
 * `previews` scripts each preview in turn: true answers, false fails. After it runs out, every preview answers.
 */
function pick(totals: object, names: string[], { stored = 0, parsed = 3, accountMatch = 'match', warnings = [] as string[],
  commit = 'imported', previews = [] as boolean[] } = {}) {
  commits.length = 0;
  const script = [...previews];
  vi.mocked(apiFetch).mockClear(); // each test counts its own calls
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    const { filename } = JSON.parse(String(init?.body)) as { filename: string };
    if (!String(url).includes('bulk-preview')) {
      commits.push(filename);
      if (commit === 'fails') throw new Error('offline');
      return ok({ filename, status: commit, transactionCount: 1, warnings: [], autoPost: { warnings: [] } });
    }
    if (script.shift() === false) throw new Error('offline');
    const open = filename.startsWith('open');
    return ok({
      filename, detectedBank: 'Generic', extractedAccountNumber: null, accountMatch, dateRange: null,
      totalParsed: parsed, duplicatesVsDb: filename.includes('stored') ? stored : 0, rowHashes: [filename],
      sampleTransactions: [], warnings, notes: open ? [NOTE] : [], ...(open ? { uncheckedFile: totals } : {}),
    });
  });
  const view = render(<BulkImportPanel />);
  fireEvent.change(view.container.querySelector('input[accept]') as HTMLInputElement,
    { target: { files: names.map((n) => new File(['x'], n, { type: 'text/csv' })) } });
  return view;
}
const text = (element: Element) => element.textContent!.replace(/\u00A0/g, ' ');
const LINE = /These amounts could not be checked/;
const ALL_STORED = 'All lines in this file are already imported.';

afterEach(() => cleanup());

describe('bulk import panel: a file that could not be checked', () => {
  it('shows one line with the totals for it, and none for a checked file; both are ready to import', async () => {
    pick({ newLines: 3, totalIn: 25000, totalOut: 10.1 }, ['open.csv', 'fine.csv']);
    const button = await screen.findByRole('button', { name: /Import 2 statements/ }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    const lines = screen.getAllByText(LINE);
    expect(lines).toHaveLength(1);
    expect(text(lines[0]!)).toBe('These amounts could not be checked against balances. 3 new lines in this file, R 25 000.00 in, R 10.10 out.'
      + ' Before you import, compare these totals with your statement. This import will not post anything automatically.');
    expect(lines[0]!.closest('li')!.textContent).toContain('open.csv');
    expect(screen.queryByText(NOTE)).toBeNull(); // the line stands in the note's place
    expect(screen.queryByRole('checkbox', { name: LINE })).toBeNull();
  });
  it('shows that line as a warning, in both themes, and announces it', async () => {
    pick({ newLines: 3, totalIn: 1, totalOut: 1 }, ['open.csv']);
    const box = (await screen.findByText(LINE)).closest('[role="status"]')!;
    for (const name of ['border-amber-500/30', 'bg-amber-500/10', 'text-amber-700', 'dark:text-amber-300', 'text-sm']) {
      expect(box.className.split(' '), name).toContain(name);
    }
  });
  it.each([
    [1, 'These totals cover the new line only. Before you import, compare them with the line on your statement not imported yet.'],
    [2, 'These totals cover the new lines only. Before you import, compare them with the lines on your statement not imported yet.'],
  ])('says the totals of a partly imported file cover the new lines only (%s new)', async (newLines, say) => {
    pick({ newLines, totalIn: 0, totalOut: 10 }, ['open-stored.csv'], { stored: 3 - newLines });
    const line = text(await screen.findByText(LINE));
    expect(line).toBe(`These amounts could not be checked against balances. ${newLines} new ${newLines === 1 ? 'line' : 'lines'} in this file,`
      + ` R 0.00 in, R 10.00 out. ${say} This import will not post anything automatically.`);
  });
  it('takes the line away once the file is imported', async () => {
    pick({ newLines: 3, totalIn: 1, totalOut: 1 }, ['open.csv']);
    await screen.findByText(LINE);
    fireEvent.click(await screen.findByRole('button', { name: /Import 1 statement/ }));
    await screen.findByText('Imported 1');
    expect(screen.queryByText(LINE)).toBeNull();
  });
});

describe('bulk import panel: a file whose lines are all imported already', () => {
  it.each(['open-stored.csv', 'fine-stored.csv'])('does not count %s as ready', async (name) => {
    pick({ newLines: 0, totalIn: 0, totalOut: 0 }, [name], { stored: 3, accountMatch: 'inconclusive' });
    expect((await screen.findByText(ALL_STORED)).getAttribute('role')).toBe('status');
    expect(screen.getByText('Already imported')).toBeTruthy();
    expect(screen.getByText('0 ready')).toBeTruthy();
    expect((screen.getByRole('button', { name: /Nothing to import/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.body.textContent).not.toMatch(/imported into|could not be checked against balances\. \d/);
    expect(screen.queryByText(NOTE)).toBeNull();
  });
  it('imports only the other files', async () => {
    pick({ newLines: 0, totalIn: 0, totalOut: 0 }, ['open-stored.csv', 'fine.csv'], { stored: 3 });
    fireEvent.click(await screen.findByRole('button', { name: /Import 1 statement/ }));
    await screen.findByText('Imported 1');
    expect(commits).toEqual(['fine.csv']);
  });
});

describe('bulk import panel: the texts round the queue', () => {
  it.each([
    [['a.csv'], '1 file has no embedded account number. It will be imported into Bank.'],
    [['a.csv', 'b.csv'], '2 files have no embedded account number. They will be imported into Bank.'],
  ])('counts the files without an account number: %s', async (names, say) => {
    const { container } = pick({}, names, { accountMatch: 'inconclusive' });
    await waitFor(() => expect(container.textContent).toContain(say));
  });
  it('says beside the rules box that rules do not run on a file that could not be checked', () => {
    const { container } = pick({}, []);
    expect(container.textContent).toContain('Auto-post rules also create and post a journal entry. Set per rule on the Rules page.'
      + ' Rules do not run on a file whose amounts could not be checked against balances.');
  });
});

/** Picks the files and presses the import button once it is there. */
async function importThem(button = /Import 1 statement/) {
  const found = await screen.findByRole('button', { name: button }) as HTMLButtonElement;
  await waitFor(() => expect(found.disabled).toBe(false));
  fireEvent.click(found);
}
const TOTALS = { newLines: 3, totalIn: 1, totalOut: 1 };

describe('bulk import panel: stored lines beside lines that could not be read', () => {
  const nothing = { newLines: 0, totalIn: 0, totalOut: 0 };
  it.each([
    [2, ['Invalid TRNAMT amount: 12x,75'], 'The 2 lines that could be read are already imported. 1 line could not be read.'],
    [1, ['Missing DTPOSTED date tag', 'Missing DTPOSTED date tag'], 'The line that could be read is already imported. 2 lines could not be read.'],
  ])('does not say all lines are imported (%s read)', async (parsed, warnings, say) => {
    const { container } = pick(nothing, ['fine-stored.csv'], { stored: parsed, parsed, warnings });
    expect((await screen.findByText(say)).getAttribute('role')).toBe('status');
    expect(screen.queryByText(ALL_STORED)).toBeNull();
    expect(screen.queryByText('Already imported')).toBeNull();
    expect(screen.getByText('Nothing new')).toBeTruthy();
    expect(screen.getByText('0 ready')).toBeTruthy();
    expect(screen.getByText('Lines that could not be read')).toBeTruthy();
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(expect.arrayContaining(warnings));
    expect(container.textContent).not.toContain('Imported with problems');
  });
  it('folds a long list of them away, under a heading without a dash', async () => {
    pick(nothing, ['fine-stored.csv'], { stored: 3, warnings: ['a', 'b', 'c', 'd'] });
    expect(await screen.findByRole('button', { name: 'Lines that could not be read: 4 messages' })).toBeTruthy();
  });
});

describe('bulk import panel: the comparison and the row\'s state', () => {
  it('has an icon on the warning', async () => {
    pick(TOTALS, ['open.csv']);
    const box = (await screen.findByText(LINE)).closest('[role="status"]')!;
    expect(box.querySelector('svg[aria-hidden]')).not.toBeNull();
  });
  it('takes the warning away when the import answers that every line was stored', async () => {
    pick(TOTALS, ['open.csv'], { commit: 'skipped' });
    await importThem();
    await screen.findByText('All duplicates');
    expect(screen.queryByText(LINE)).toBeNull();
  });
  it('takes the warning away when reading the file again fails', async () => {
    pick(TOTALS, ['open.csv'], { commit: 'fails', previews: [true, false] });
    await importThem();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry parse' }));
    await screen.findByText('Parse error');
    expect(screen.queryByText(LINE)).toBeNull();
  });
});

describe('bulk import panel: checking an already imported file again', () => {
  const nothing = { newLines: 0, totalIn: 0, totalOut: 0 };
  it('reads the file again with the preview call', async () => {
    pick(nothing, ['fine-stored.csv'], { stored: 3 });
    fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(vi.mocked(apiFetch).mock.calls.filter(([url]) => String(url).includes('bulk-preview'))).toHaveLength(2));
    expect(commits).toEqual([]);
  });
  it('shows only the failure when that fails', async () => {
    pick(nothing, ['fine-stored.csv'], { stored: 3, previews: [true, false] });
    fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    await screen.findByText('Parse error');
    expect(screen.queryByText(ALL_STORED)).toBeNull();
    expect(screen.queryByText('Already imported')).toBeNull();
  });
  it('offers no such action on a file with something to import', async () => {
    pick(TOTALS, ['open.csv']);
    await screen.findByText(LINE);
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
  });
});

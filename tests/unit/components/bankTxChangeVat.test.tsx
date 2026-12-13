/**
 * Bulk "Change VAT": the selection bar shows the button on the New and Reviewed tabs (Reviewed gets only this action),
 * and the dialog previews (dry run, nothing written), confirms batch by batch (25 per call, each line pinned to the
 * journal the preview saw) and shows one combined result with the skipped lines grouped by reason, then reloads.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
import { apiFetch } from '@/lib/apiFetch';
import { BankTxSelectionBar } from '@/components/accounting/bank-transactions/BankTxSelectionBar';
import { ChangeVatModal } from '@/components/accounting/bank-transactions/changeVat/ChangeVatModal';

useApiJsonOverMock();

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200 });
const bodies = () => vi.mocked(apiFetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
const changed = (n: number) => ({
  id: id(n), fromVatCode: 'none', toVatCode: 'standard', entryDate: '2026-06-10', amount: 115, vatDelta: 15,
  originalJournalEntryId: `je-${n}`, newJournalEntryId: `new-${n}`, reversalJournalEntryId: `rev-${n}`,
});
const answer = (ids: string[], dryRun: boolean, skip: Set<string> = new Set()) => ({
  dryRun, toVatCode: 'standard',
  changed: ids.filter((i) => !skip.has(i)).map((i) => changed(Number(i.slice(-12)))),
  unchanged: [],
  skipped: ids.filter((i) => skip.has(i)).map((i) => ({ id: i, reason: 'This line is a transfer between bank accounts; transfers carry no VAT.' })),
  totals: { outputVatDelta: ids.filter((i) => !skip.has(i)).length * 15, inputVatDelta: 0 },
});

beforeEach(() => { vi.mocked(apiFetch).mockReset(); });
afterEach(cleanup);

const barProps = { count: 2, busy: new Set<string>(), onBulkAccept: vi.fn(), onBatchAccept: vi.fn(), onBatchDelete: vi.fn(), onToggleBatchEdit: vi.fn(), onClear: vi.fn() };

describe('BankTxSelectionBar: Change VAT', () => {
  it('on the Reviewed tab (showActions false) shows only Change VAT among the actions', () => {
    const onChangeVat = vi.fn();
    render(<BankTxSelectionBar {...barProps} showActions={false} onChangeVat={onChangeVat} />);
    expect(screen.queryByRole('button', { name: /Mark as Reviewed/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Change VAT/ }));
    expect(onChangeVat).toHaveBeenCalledTimes(1);
  });

  it('on the New tab it sits beside the other actions; without the handler (other tabs) it is not shown', () => {
    const { unmount } = render(<BankTxSelectionBar {...barProps} showActions onChangeVat={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Mark as Reviewed/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Change VAT/ })).toBeTruthy();
    unmount();
    render(<BankTxSelectionBar {...barProps} showActions={false} />);
    expect(screen.queryByRole('button', { name: /Change VAT/ })).toBeNull();
  });
});

async function pickStandard() {
  fireEvent.click(screen.getByRole('combobox', { name: /New VAT code/ }));
  fireEvent.click(await screen.findByRole('option', { name: 'Standard 15%' }));
}

describe('ChangeVatModal', () => {
  it('previews as a dry run, then confirms only the changing lines pinned to their journals, and reloads on Done', async () => {
    const ids = [id(1), id(2)];
    vi.mocked(apiFetch).mockResolvedValueOnce(ok(answer(ids, true, new Set([id(2)]))));
    vi.mocked(apiFetch).mockResolvedValueOnce(ok(answer([id(1)], false)));
    const onChanged = vi.fn(); const onClose = vi.fn();
    render(<ChangeVatModal open ids={ids} onClose={onClose} onChanged={onChanged} />);
    expect(screen.getByRole('button', { name: 'Preview' }).hasAttribute('disabled')).toBe(true);
    await pickStandard();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect((await screen.findByTestId('change-vat-summary')).textContent).toMatch(/1 line will change\. 1 line skipped\./);
    expect(screen.getByTestId('change-vat-impact').textContent).toMatch(/Output VAT \+/);
    expect(screen.getByRole('list', { name: 'Skipped lines' }).textContent).toMatch(/1 line: This line is a transfer/);
    expect(bodies()[0]).toEqual({ transactionIds: ids, vatCode: 'standard', dryRun: true });
    expect(onChanged).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Change 1 line to Standard 15%' }));
    expect((await screen.findByTestId('change-vat-summary')).textContent).toMatch(/1 line changed\. 1 line skipped\./);
    expect(bodies()[1]).toEqual({ transactionIds: [id(1)], vatCode: 'standard', dryRun: false, expectedJournals: { [id(1)]: 'je-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('sends 60 lines in batches of 25, 25 and 10, and shows one combined result', async () => {
    const ids = Array.from({ length: 60 }, (_v, i) => id(i + 1));
    vi.mocked(apiFetch).mockImplementation((async (_u: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body)) as { transactionIds: string[]; dryRun: boolean };
      return ok(answer(b.transactionIds, b.dryRun));
    }) as never);
    render(<ChangeVatModal open ids={ids} onClose={vi.fn()} onChanged={vi.fn()} />);
    await pickStandard();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect((await screen.findByTestId('change-vat-summary')).textContent).toMatch(/60 lines will change/);
    expect(bodies().map((b) => b.transactionIds.length)).toEqual([25, 25, 10]);
    fireEvent.click(screen.getByRole('button', { name: 'Change 60 lines to Standard 15%' }));
    await waitFor(() => expect(screen.getByTestId('change-vat-summary').textContent).toMatch(/60 lines changed/));
    expect(bodies().slice(3).map((b) => [b.transactionIds.length, b.dryRun])).toEqual([[25, false], [25, false], [10, false]]);
  });

  it('a failed batch stops the run and says how many were not sent', async () => {
    const ids = Array.from({ length: 30 }, (_v, i) => id(i + 1));
    vi.mocked(apiFetch).mockResolvedValueOnce(ok(answer(ids.slice(0, 25), true)));
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ success: false, error: { message: 'Forbidden' } }), { status: 403 }));
    render(<ChangeVatModal open ids={ids} onClose={vi.fn()} onChanged={vi.fn()} />);
    await pickStandard();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect((await screen.findByTestId('change-vat-summary')).textContent).toMatch(/25 lines will change\. 5 lines not sent\./);
    expect(screen.getByRole('alert')).toBeTruthy();
  });
});

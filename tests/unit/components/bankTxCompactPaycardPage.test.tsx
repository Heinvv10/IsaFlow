/**
 * #1658: on the real page, a pay card (a bank account filed under a group) opens in the compact view, other accounts in
 * the full view, and the choice is remembered per kind. A row's dropdown change in the compact view is saved through the
 * existing bank-transactions-action endpoint (save_dimensions / save_selection), one row is posted with Accept and the
 * ticked rows with Batch Allocate (both `allocate`). The page, table and action hooks are real; only the network is not.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useApiJsonOverMock } from '../helpers/apiJsonOverMock';
import { summaryAcct } from '../helpers/bankSummaryFixture';

vi.mock('@/lib/apiFetch', async () => (await import('../helpers/apiJsonOverMock')).mockedApiFetchModule());
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('@/utils/toast', () => ({ notify: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
const router = vi.hoisted(() => ({ isReady: true, query: {} as Record<string, string>, pathname: '/', push: vi.fn(), replace: vi.fn() }));
vi.mock('next/router', () => ({ useRouter: () => router }));
vi.mock('@/components/layout/AppLayout', () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/accounting/bank-transactions/BankTxBankCards', () => ({
  BankTxBankCards: ({ onSelectBank }: { onSelectBank: (id: string) => void }) => <button type="button" onClick={() => onSelectBank('main')}>Open main</button>,
}));
vi.mock('@/components/accounting/bank-transactions/BankTxModals', () => ({ BankTxModals: () => null }));
vi.mock('@/components/accounting/bank-transactions/AutoPostRunsPanel', () => ({ AutoPostRunsPanel: () => null }));
vi.mock('@/components/accounting/bank-transactions/bulkAccept/BulkAcceptButton', () => ({ BulkAcceptButton: () => null }));
vi.mock('@/components/accounting/bank-transactions/transferLinks', () => ({ useRelinkTransfersWithTick: () => [false, 0], TransferLinkNotice: () => null }));
useApiJsonOverMock();

import { apiFetch } from '@/lib/apiFetch';
import BankTransactionsPage from '../../../pages/accounting/bank-transactions/index';
import { rowLabel } from '@/components/accounting/bankTx/bankTxRowLabel';

const CARD = summaryAcct('card', { accountName: 'PC - Paycard - Alice', groupId: 'g', groupName: 'Paycards' });
const MAIN = summaryAcct('main', { accountName: 'Primary bank' });
const TXS = [
  { id: 't1', description: 'SHELL MIDRAND', amount: -100, transactionDate: '2026-12-01', status: 'imported' },
  { id: 't2', description: 'ENGEN N4', amount: -200, transactionDate: '2026-12-02', status: 'imported' },
];
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200 });
const posted = () => vi.mocked(apiFetch).mock.calls
  .filter(c => String(c[0]) === '/api/accounting/bank-transactions-action')
  .map(c => JSON.parse(String((c[1] as RequestInit).body)) as Record<string, unknown>);

beforeEach(() => {
  localStorage.clear();
  router.query = { account_id: 'card' };
  vi.mocked(apiFetch).mockReset();
  vi.mocked(apiFetch).mockImplementation(async (u) => {
    const url = String(u);
    if (url.includes('bank-account-summaries')) return ok({ asAt: '2026-12-23', accounts: [MAIN, CARD] });
    if (url.includes('/api/accounting/bank-transactions?')) return ok({ transactions: TXS, total: 2 });
    if (url.includes('accounting-settings')) return ok({ value: 'true' });
    if (url.includes('chart-of-accounts')) return ok([{ id: 'gl1', accountCode: '6200', accountName: 'Fuel' }]);
    if (url.includes('cc_type=cc1')) return ok({ items: [{ id: 'cc1a', code: 'CC100', name: 'Region North' }] });
    if (url.includes('cc_type=cc2')) return ok({ items: [{ id: 'cc2a', code: 'PRJ1', name: 'Project Alpha', fnoCode: 'CC100' }] });
    if (url.includes('business-units')) return ok({ items: [{ id: 'bu1', code: 'NOG', name: 'Gauteng' }] });
    if (url.includes('/api/accounting/suppliers')) return ok([]);
    if (url.includes('/api/accounting/customers')) return ok([]);
    if (url.includes('bank-transactions-action')) return ok({ saved: true });
    return ok({});
  });
});
afterEach(() => { cleanup(); });

const label = rowLabel(TXS[0]!);
const ruleHeader = () => screen.getByRole('columnheader', { name: 'Rule' });
const compactButton = () => screen.getByRole('button', { name: 'Compact view' });
/** Opens a row's dropdown and chooses; waits for the option, whose list may still be loading. */
const pick = async (combo: string, option: string) => {
  fireEvent.click(screen.getByRole('combobox', { name: `${combo}, ${label}` }));
  fireEvent.click(await within(screen.getByRole('listbox')).findByRole('option', { name: option }));
};
const noteUpdates = () => posted().filter(b => b.action === 'update_notes');
const expectCompact = () => expect(compactButton().getAttribute('aria-pressed')).toBe('true');
/** The row is drawn, with its dimension dropdowns (the company setting has arrived). */
async function ready() {
  await screen.findByRole('combobox', { name: `Cost centre 1, ${label}` });
  await screen.findByRole('combobox', { name: `Business unit, ${label}` });
}

describe('compact view by account kind', () => {
  it('a pay card (grouped account) opens compact; switching it off is remembered for pay cards only', async () => {
    const view = render(<BankTransactionsPage />);
    await ready();
    expect(compactButton().getAttribute('aria-pressed')).toBe('true');
    expect(ruleHeader().className).toContain('lg:hidden');
    fireEvent.click(compactButton());
    expect(compactButton().getAttribute('aria-pressed')).toBe('false');
    expect(ruleHeader().className).not.toContain('lg:hidden');
    view.unmount();
    render(<BankTransactionsPage />);
    await ready();
    expect(compactButton().getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem('isaflow_bank_compact')).toBeNull(); // the other accounts' choice is untouched
  });

  it('a primary account opens in the full view and can be switched to compact', async () => {
    router.query = { account_id: 'main' };
    render(<BankTransactionsPage />);
    await ready();
    expect(compactButton().getAttribute('aria-pressed')).toBe('false');
    expect(ruleHeader().className).not.toContain('lg:hidden');
    fireEvent.click(compactButton());
    expect(ruleHeader().className).toContain('lg:hidden');
    expect(localStorage.getItem('isaflow_bank_compact')).toBe('true');
  });

  it('the toggle says that grouped accounts open compact', async () => {
    render(<BankTransactionsPage />);
    await ready();
    expect(compactButton().getAttribute('title')).toContain('Accounts in a group (such as pay cards) open in this view by default.');
  });
});

describe('saving from the compact view goes through the existing API', () => {
  it('a CC1 and an account change are saved per row, then Accept posts that row with them', async () => {
    render(<BankTransactionsPage />);
    await ready();
    expectCompact();
    await pick('Cost centre 1', 'CC100 Region North');
    await waitFor(() => expect(posted().at(-1)).toEqual({ action: 'save_dimensions', bankTransactionId: 't1', cc1Id: 'cc1a', cc2Id: null, buId: null }));
    await pick('Business unit', 'Gauteng');
    await waitFor(() => expect(posted().at(-1)).toEqual({ action: 'save_dimensions', bankTransactionId: 't1', cc1Id: 'cc1a', cc2Id: null, buId: 'bu1' }));
    fireEvent.click(screen.getByRole('button', { name: `Unallocated. Choose account, ${label}` }));
    fireEvent.click(await screen.findByRole('button', { name: /^6200\s*Fuel$/ }));
    await waitFor(() => expect(posted().at(-1)).toEqual({ action: 'save_selection', bankTransactionId: 't1', selectionType: 'account', selectionEntityId: 'gl1', vatCode: 'none' }));
    fireEvent.click(screen.getByRole('button', { name: `Accept, ${label}` }));
    await waitFor(() => expect(posted().at(-1)).toEqual({
      action: 'allocate', bankTransactionId: 't1', allocationType: 'account', vatCode: 'none', autoApply: 'fifo', contraAccountId: 'gl1', cc1Id: 'cc1a', buId: 'bu1',
    }));
  });

  it('the ticked rows are posted together with Batch Allocate', async () => {
    render(<BankTransactionsPage />);
    await ready();
    expectCompact();
    for (const t of TXS) {
      fireEvent.click(screen.getByRole('button', { name: `Unallocated. Choose account, ${rowLabel(t)}` }));
      fireEvent.click(await screen.findByRole('button', { name: /^6200\s*Fuel$/ }));
      fireEvent.click(screen.getByRole('checkbox', { name: `Select ${rowLabel(t)}` }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Batch Allocate' }));
    await waitFor(() => expect(posted().filter(b => b.action === 'allocate').map(b => [b.bankTransactionId, b.contraAccountId]))
      .toEqual([['t1', 'gl1'], ['t2', 'gl1']]));
  });
});

describe('notes in the compact view (pay cards open in it)', () => {
  const openNote = async () => {
    render(<BankTransactionsPage />);
    await ready();
    expectCompact();
    fireEvent.click(screen.getByRole('button', { name: `Add note, ${label}` }));
    return screen.getByRole('textbox', { name: `Note, ${label}` });
  };

  it('the row note control opens the input, saves for that line, then marks the row and names the note', async () => {
    const input = await openNote();
    fireEvent.change(input, { target: { value: 'taxi to site' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(noteUpdates()).toEqual([{ action: 'update_notes', bankTransactionId: 't1', notes: 'taxi to site' }]));
    const control = await screen.findByRole('button', { name: `Note, ${label}: taxi to site` });
    expect(control.querySelector('[data-note-marker]')).not.toBeNull();
    expect(posted().filter(b => b.action === 'allocate')).toEqual([]); // Enter on a note never accepts the line
  });

  it('Escape leaves the note unsaved, and the next edit still saves', async () => {
    const input = await openNote();
    fireEvent.change(input, { target: { value: 'typo' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.click(await screen.findByRole('button', { name: `Add note, ${label}` }));
    expect(noteUpdates()).toEqual([]);
    const again = screen.getByRole('textbox', { name: `Note, ${label}` });
    fireEvent.change(again, { target: { value: 'fuel' } });
    fireEvent.blur(again);
    await waitFor(() => expect(noteUpdates().map(b => b.notes)).toEqual(['fuel']));
  });
});

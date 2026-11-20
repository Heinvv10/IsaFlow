/**
 * #1653: the CC2 select of a new bank row offers only the chosen CC1's children, an overhead CC2 under
 * Head Office can be picked and saved, and changing CC1 drops a CC2 that no longer belongs.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BankTxDimensionCells } from '@/components/accounting/bankTx/BankTxDimensionCells';
import type { BankTx, BankTxTableProps, RowSelection, SelectOption } from '@/components/accounting/bankTx/bankTxTypes';

const CC1: SelectOption[] = [
  { id: 'fno-a', code: 'A', name: 'Alpha' }, { id: 'fno-b', code: 'B', name: 'Beta' },
  { id: 'fno-ho', code: 'HO', name: 'Head Office' },
];
const CC2: SelectOption[] = [
  { id: 'p1', code: 'P1', name: 'Project one', fnoId: 'fno-a' },
  { id: 'p3', code: 'P3', name: 'Project three', fnoId: 'fno-b' },
  { id: 'ho-bank', code: 'HO-BANK', name: 'Bank charges', fnoId: 'fno-ho' },
];
const TX = { id: 'tx-1', description: 'FNB FEE', amount: -50, status: 'unallocated' } as unknown as BankTx;

afterEach(cleanup);

function mount(sel: Partial<RowSelection>, onDim = vi.fn()) {
  const table = {
    cc1Options: CC1, cc2Options: CC2, buOptions: [], showCC: true, showBU: false,
    glAccounts: [], suppliers: [], customers: [], transferTargets: [],
    onRowVatChange: vi.fn(), onRowDimensionChange: onDim,
  } as unknown as BankTxTableProps;
  render(<table><tbody><tr>
    <BankTxDimensionCells tx={TX} sel={{ type: 'account', entityId: '', label: '', vatCode: 'none', ...sel }}
      rowType="account" isNew label="FNB FEE" table={table} />
  </tr></tbody></table>);
  return onDim;
}
const optionLabels = () => screen.getAllByRole('option').map(o => o.textContent ?? '');
const openCc2 = () => fireEvent.click(screen.getByRole('combobox', { name: /Cost centre 2/ }));
const openCc1 = () => fireEvent.click(screen.getByRole('combobox', { name: /Cost centre 1/ }));

describe('bank row CC2 select', () => {
  it('offers exactly the chosen CC1’s projects', () => {
    mount({ cc1Id: 'fno-a' }); openCc2();
    expect(optionLabels().filter(l => l !== '—')).toEqual(['P1 Project one']);
  });
  it('offers the other CC1’s own project, not the first one’s', () => {
    mount({ cc1Id: 'fno-b' }); openCc2();
    expect(optionLabels().filter(l => l !== '—')).toEqual(['P3 Project three']);
  });
  it('offers the overhead CC2 under Head Office and saves it with its CC1', () => {
    const onDim = mount({ cc1Id: 'fno-ho' }); openCc2();
    fireEvent.click(within(screen.getByRole('listbox')).getByText('HO-BANK Bank charges'));
    expect(onDim).toHaveBeenCalledWith('tx-1', 'fno-ho', 'ho-bank', '');
  });
  it('picking a CC2 with no CC1 chosen sets its CC1', () => {
    const onDim = mount({}); openCc2();
    fireEvent.click(within(screen.getByRole('listbox')).getByText('P3 Project three'));
    expect(onDim).toHaveBeenCalledWith('tx-1', 'fno-b', 'p3', '');
  });
  it('changing CC1 drops a CC2 that is not its child', () => {
    const onDim = mount({ cc1Id: 'fno-a', cc2Id: 'p1' }); openCc1();
    fireEvent.click(within(screen.getByRole('listbox')).getByText('B Beta'));
    expect(onDim).toHaveBeenCalledWith('tx-1', 'fno-b', '', '');
  });
});

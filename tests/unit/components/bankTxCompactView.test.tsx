/**
 * #1658: the compact allocation view of the bank grid (pay cards) and the narrow dimension columns.
 * Compact drops the Rule column from the desktop table (the card list below lg keeps it), draws the note as an icon
 * button, keeps the account, VAT and CC1 / CC2 / BU dropdowns inline, and says the rule in the description's tooltip.
 * In both views a dimension cell has a fixed narrow width and a tooltip with the whole chosen label.
 */
import { describe, it, expect } from 'vitest';
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { BankTxTable } from '@/components/accounting/BankTxTable';
import { rowLabel } from '@/components/accounting/bankTx/bankTxRowLabel';
import { TXS, SELECTIONS, tableProps } from './bankTxTableFixture';

const row = rowLabel(TXS[0]!);
const combobox = (name: string) => screen.getByRole('combobox', { name: `${name}, ${row}` });
const header = (name: string) => screen.getByRole('columnheader', { name });
const cellOf = (el: Element) => el.closest('td')!;

const props = (compact: boolean) => tableProps({
  compact,
  transactions: [{ ...TXS[0]!, allocationRuleName: 'Fuel rule' }],
  cc1Options: [{ id: 'x', code: 'CC100', name: 'Northern Region Distribution Centre' }],
  buOptions: [{ id: 'z', name: 'Network Operations Gauteng Region' }],
  rowSelections: { a: { ...SELECTIONS.a!, cc1Id: 'x', buId: 'z' } },
});

describe('bank grid: compact allocation view (#1658)', () => {
  it('hides Rule on the desktop table only, and still says it to a screen reader there', () => {
    render(<BankTxTable {...props(true)} />);
    expect(header('Rule').className).toContain('lg:hidden');
    expect(cellOf(screen.getByTitle('Fuel rule')).className).toContain('lg:hidden');
    expect(screen.getByText('Rule: Fuel rule').className).toBe('sr-only max-lg:hidden');
  });

  it('keeps the note control: an icon with a marker on desktop, the note text in the card list', () => {
    render(<BankTxTable {...props(true)} />);
    const control = screen.getByRole('button', { name: `Note, ${row}: lunch` });
    expect(header('Notes').className).not.toContain('lg:hidden');
    expect(cellOf(control).className).not.toContain('lg:hidden');
    expect(control.querySelector('svg')!.parentElement!.className).toContain('max-lg:hidden');
    expect(control.querySelector('[data-note-marker]')).not.toBeNull();
    expect(within(control).getByText('lunch').parentElement!.className).toBe('lg:hidden');
  });

  it('the full view keeps Notes and Rule', () => {
    render(<BankTxTable {...props(false)} />);
    expect(header('Notes').className).not.toContain('lg:hidden');
    expect(header('Rule').className).not.toContain('lg:hidden');
    const control = screen.getByRole('button', { name: `Note, ${row}: lunch` });
    expect(cellOf(control).className).not.toContain('lg:hidden');
    expect(control.querySelector('svg')).toBeNull();
    expect(screen.queryByText('Rule: Fuel rule')).toBeNull();
  });

  it('keeps the account, VAT and dimension dropdowns inline, at the densest size', () => {
    render(<BankTxTable {...props(true)} />);
    expect(screen.getByRole('button', { name: `6100 Entertainment. Choose account, ${row}` })).toBeTruthy();
    for (const name of ['Allocation type', 'VAT', 'Cost centre 1', 'Cost centre 2', 'Business unit']) {
      expect(combobox(name).className, name).toContain('min-h-[24px]');
      expect(combobox(name).className, `${name} stays a 44px touch target below lg`).toContain('max-lg:min-h-11');
    }
    expect(screen.getByRole('button', { name: `Accept, ${row}` })).toBeTruthy();
  });

  it('the full view keeps the comfortable size', () => {
    render(<BankTxTable {...props(false)} />);
    expect(combobox('Cost centre 1').className).toContain('min-h-[32px]');
  });

  it('shows the description on one line, with the note and rule in its tooltip', () => {
    render(<BankTxTable {...props(true)} />);
    const text = screen.getByTitle(/WOOLWORTHS FOOD/);
    expect(text.getAttribute('title')).toBe('WOOLWORTHS FOOD\nNote: lunch\nRule: Fuel rule');
    expect(text.className).not.toContain('lg:line-clamp-2');
  });
});

describe('bank grid: the description gets the width, the dimension columns are narrow (#1658)', () => {
  it.each([false, true])('description takes the remaining width (compact=%s)', (compact) => {
    render(<BankTxTable {...props(compact)} />);
    expect(header('Description').className).toContain('lg:w-full');
  });

  it.each([false, true])('a dimension cell is a fixed narrow box with the whole label as its tooltip (compact=%s)', (compact) => {
    render(<BankTxTable {...props(compact)} />);
    const cc1 = combobox('Cost centre 1').closest('[data-dim-cell]')!;
    expect(cc1.className).toContain('lg:w-20');
    expect(cc1.getAttribute('title')).toBe('CC100 Northern Region Distribution Centre');
    expect(combobox('Business unit').closest('[data-dim-cell]')!.getAttribute('title')).toBe('Network Operations Gauteng Region');
    // Nothing chosen: no tooltip saying "—".
    expect(combobox('Cost centre 2').closest('[data-dim-cell]')!.getAttribute('title')).toBeNull();
  });

  it('an allocated row dimension sits in the same narrow box', () => {
    render(<BankTxTable {...tableProps({ transactions: [{ ...TXS[4]!, cc1Code: 'CC100', cc1Name: 'Region North' }] })} />);
    expect(screen.getByText('CC100').closest('[data-dim-cell]')!.className).toContain('lg:w-20');
  });
});
